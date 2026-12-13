import Database from 'better-sqlite3'
import { Kysely, SqliteDialect, sql } from 'kysely'
// Kysely ≥ 0.29 expose le moteur de migration sur le sous-chemin kysely/migration.
import { Migrator, type MigrationProvider, type Migration, type MigrationResult, type MigrationResultSet } from 'kysely/migration'
import { promises as fs, mkdirSync, existsSync } from 'fs'
import * as path from 'path'
import { env } from '../config/env'
import { logger } from '../logger'
import { errorRef } from '../errors/catalog'
import { restrictDbFilePermissions } from './filePermissions'
import type { DB } from './schema'

// Exported for backend/__tests__/db/client.test.ts - regression coverage for the
// split(';')-before-comment-filtering bug and the transactional-atomicity fix below
// (see the internal notes). Atomicity including the kysely_migration record: runMigrations.
export class SqlFileMigrationProvider implements MigrationProvider {
  constructor(private migrationsDir: string) {}

  async getMigrations(): Promise<Record<string, Migration>> {
    const files = await fs.readdir(this.migrationsDir)
    const sqlFiles = files.filter(f => f.endsWith('.sql')).sort()

    const migrations: Record<string, Migration> = {}
    for (const file of sqlFiles) {
      const name = file.replace('.sql', '')
      const filePath = path.join(this.migrationsDir, file)
      migrations[name] = {
        async up(db: Kysely<unknown>) {
          const content = await fs.readFile(filePath, 'utf-8')
          // Strip comment lines BEFORE splitting on ';' - a ';' inside a '--' comment
          // (prose, not SQL) must never be mistaken for a statement terminator. This
          // does not handle a ';' inside a SQL string literal (e.g. seed-data INSERTs
          // with free text) - migrations here are DDL-only, so that case doesn't arise
          // in practice, but it's a known limitation if that ever changes.
          const withoutComments = content
            .split('\n')
            .filter(line => !line.trim().startsWith('--'))
            .join('\n')
          const statements = withoutComments
            .split(';')
            .map(s => s.trim())
            .filter(s => s.length > 0)

          // SAVEPOINT plutôt que db.transaction() : seul, il ouvre et valide sa propre transaction (appel direct de
          // up(), tests du parseur) ; dans la transaction d'une étape de runMigrations, il s'y emboîte, alors
          // qu'un second BEGIN y serait refusé. Dans les deux cas, une instruction en échec annule tout le fichier.
          await sql.raw('SAVEPOINT sql_file_migration').execute(db)
          try {
            for (const stmt of statements) {
              await sql.raw(stmt).execute(db)
            }
          } catch (error) {
            await sql.raw('ROLLBACK TO SAVEPOINT sql_file_migration').execute(db)
            await sql.raw('RELEASE SAVEPOINT sql_file_migration').execute(db)
            throw error
          }
          await sql.raw('RELEASE SAVEPOINT sql_file_migration').execute(db)
        },
      }
    }
    return migrations
  }
}

function createDatabase(): { sqlite: Database.Database; existedBefore: boolean } {
  const dbDir = path.dirname(env.DB_PATH)
  mkdirSync(dbDir, { recursive: true })

  // Captured BEFORE `new Database(...)` below, which creates the file as a side effect if it
  // doesn't exist yet - the only point at which "did a DB already exist before this process"
  // can still be observed. Used by db/backup.ts to skip the pre-migration backup (and its WARN
  // on failure) on a genuine first startup, where there is nothing to back up.
  const existedBefore = env.DB_PATH === ':memory:' ? false : existsSync(env.DB_PATH)

  const sqlite = new Database(env.DB_PATH)
  sqlite.pragma('journal_mode = WAL')
  sqlite.pragma('foreign_keys = ON')
  // Défense en profondeur : le mutex de connexion unique de Kysely rend SQLITE_BUSY
  // structurellement impossible sur ce process (cf. docs/dev/security-rules.md, finding #1
  // de l'audit 2026-07-27) ; ce timeout ne protège qu'un futur scénario multi-connexions
  // (CLI de migration/backup ouvrant sa propre connexion pendant que le serveur tourne).
  sqlite.pragma('busy_timeout = 5000')
  restrictDbFilePermissions(env.DB_PATH)
  return { sqlite, existedBefore }
}

const { sqlite, existedBefore: dbFileExistedBeforeInit } = createDatabase()
export { dbFileExistedBeforeInit }

export const db = new Kysely<DB>({
  dialect: new SqliteDialect({ database: sqlite }),
})

// Uses better-sqlite3's native backup() API rather than a raw file copy: it produces a
// transactionally-consistent snapshot of a WAL-mode DB, including pages still only in
// the -wal file that a plain fs.copyFileSync would miss (no checkpoint happens on its
// own between writes and a later cp). Keeps `sqlite` un-exported/encapsulated - callers
// only get this narrow operation, not the raw connection.
export async function backupDatabaseFile(destPath: string): Promise<void> {
  await sqlite.backup(destPath)
}

// migrationsDir/targetDb are injectable only so backend/__tests__/db/client.test.ts can point
// them at a fixture directory + a fresh, unmigrated Kysely instance to verify the
// FATAL/process.exit(1) path on a deliberately broken migration - a shared, already-migrated
// db can't be reused for this: Kysely's Migrator requires the provider to still know about
// every migration already recorded as executed, so swapping in a fixture-only provider
// against the real singleton throws "corrupted migrations" before anything runs. Production
// always uses the defaults (real migrations/ directory, the module singleton).
function createMigrator(migrationsDir: string, targetDb: Kysely<DB>): Migrator {
  return new Migrator({
    db: targetDb,
    provider: new SqlFileMigrationProvider(migrationsDir),
  })
}

// Une étape de migration : le corps d'une migration ET sa ligne dans kysely_migration, dans une seule transaction.
// Le Migrator de Kysely n'ouvre aucune transaction sur SQLite (SqliteAdapter.supportsTransactionalDdl vaut
// false) : il exécute up(), puis enregistre la migration par une instruction séparée. Une coupure entre les deux
// (hôte ARM) laissait une migration appliquée mais non enregistrée, rejouée au démarrage suivant
// sur une base déjà migrée, donc E008 à chaque démarrage. BEGIN IMMEDIATE est émis sur la connexion unique de
// better-sqlite3 (SqliteDriver n'en ouvre qu'une, et rien d'autre ne tourne avant la fin des migrations) : tout
// ce que le Migrator exécute ensuite, enregistrement compris, en fait partie. migrateUp() n'applique qu'une
// migration : chacune reste sa propre transaction, celles d'avant un échec restent appliquées.
async function migrateOneStep(migrationsDir: string, targetDb: Kysely<DB>): Promise<MigrationResultSet> {
  await sql.raw('BEGIN IMMEDIATE').execute(targetDb)
  let resultSet: MigrationResultSet
  try {
    resultSet = await createMigrator(migrationsDir, targetDb).migrateUp()
  } catch (error) {
    await sql.raw('ROLLBACK').execute(targetDb)
    throw error
  }
  await sql.raw(resultSet.error === undefined ? 'COMMIT' : 'ROLLBACK').execute(targetDb)
  return resultSet
}

async function migrateAllInSteps(migrationsDir: string, targetDb: Kysely<DB>): Promise<MigrationResultSet> {
  const results: MigrationResult[] = []
  for (;;) {
    let step: MigrationResultSet
    try {
      step = await migrateOneStep(migrationsDir, targetDb)
    } catch (error) {
      return { error, results }
    }
    results.push(...(step.results ?? []))
    if (step.error !== undefined || step.results === undefined || step.results.length === 0) {
      return { error: step.error, results }
    }
  }
}

export async function runMigrations(
  migrationsDir: string = path.join(__dirname, 'migrations'),
  targetDb: Kysely<DB> = db
): Promise<void> {
  const { error, results } = await migrateAllInSteps(migrationsDir, targetDb)

  for (const result of results ?? []) {
    if (result.status === 'Success') {
      logger.info(`Migration applied: ${result.migrationName}`)
    } else if (result.status === 'Error') {
      logger.error(`Migration failed: ${result.migrationName}`)
    }
  }

  if (error) {
    logger.fatal({ err: error }, `Database migration failed - cannot start ${errorRef('E008')}`)
    process.exit(1)
  }

  if (results && results.length === 0) {
    logger.info('Database schema up to date')
  }
}

// Same injectable migrationsDir/targetDb pattern as runMigrations(), for the same reason
// (test fixtures). Used by db/backup.ts to skip the pre-migration backup on a restart
// where the schema is already up to date - avoids burning a DB_BACKUP_RETENTION slot on
// every startup regardless of whether a migration is actually about to run.
export async function hasPendingMigrations(
  migrationsDir: string = path.join(__dirname, 'migrations'),
  targetDb: Kysely<DB> = db
): Promise<boolean> {
  const migrator = createMigrator(migrationsDir, targetDb)
  const migrations = await migrator.getMigrations()
  return migrations.some(m => m.executedAt === undefined)
}

export async function getPreference(key: string): Promise<string | null> {
  const row = await db
    .selectFrom('preferences')
    .select('value')
    .where('key', '=', key)
    .executeTakeFirst()
  return row?.value ?? null
}
