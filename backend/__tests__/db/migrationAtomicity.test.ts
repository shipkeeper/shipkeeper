import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest'
import { Kysely, SqliteDialect, InsertQueryNode, sql, type KyselyPlugin } from 'kysely'
import Database from 'better-sqlite3'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import type { DB } from '../../db/schema'

vi.mock('../../config/env', () => ({
  env: { DB_PATH: ':memory:' },
}))

vi.mock('../../logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn(), debug: vi.fn() },
}))

// Atomicité d'une migration, enregistrement compris : une migration qui échoue, où que ce soit (une de ses
// instructions, ou l'écriture de sa ligne dans kysely_migration après son corps), laisse la base strictement
// identique (schéma, lignes de toutes les tables, sqlite_sequence, migrations enregistrées). Sans quoi une
// coupure entre le corps et son enregistrement laisse une migration appliquée mais non enregistrée, rejouée au
// démarrage suivant sur une base déjà migrée.

const MIGRATIONS_DIR = path.join(__dirname, '../../db/migrations')
const MIGRATION_0024 = '0024_deploy_tracking_states.sql'

let tmpDir: string
let sqlite: Database.Database
let testDb: Kysely<DB>

// Coupure simulée juste après le corps d'une migration : l'écriture de sa ligne dans kysely_migration échoue.
const failMigrationRecord: KyselyPlugin = {
  transformQuery(args) {
    if (InsertQueryNode.is(args.node) && args.node.into?.table.identifier.name === 'kysely_migration') {
      throw new Error('coupure simulée avant l\'enregistrement de la migration')
    }
    return args.node
  },
  transformResult(args) {
    return Promise.resolve(args.result)
  },
}

async function runMigrationsOn(target: Kysely<DB>): Promise<{ exited: boolean }> {
  const { runMigrations } = await import('../../db/client')
  const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)
  await runMigrations(tmpDir, target)
  const exited = exitSpy.mock.calls.some(([code]) => code === 1)
  exitSpy.mockRestore()
  return { exited }
}

async function raw<T>(query: string): Promise<T[]> {
  return (await sql.raw<T>(query).execute(testDb)).rows
}

// État complet de la base : chaque objet de sqlite_master avec son SQL, et toutes les lignes de toutes les tables
// (sqlite_sequence, kysely_migration et kysely_migration_lock comprises), triées pour une comparaison stable.
async function snapshot(): Promise<{ schema: unknown[]; rows: Record<string, string[]> }> {
  const schema = await raw<{ type: string; name: string; tbl_name: string; sql: string | null }>(
    'SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name'
  )
  const rows: Record<string, string[]> = {}
  for (const { name } of schema.filter(o => o.type === 'table')) {
    rows[name] = (await raw<Record<string, unknown>>(`SELECT * FROM "${name}"`)).map(r => JSON.stringify(r)).sort()
  }
  return { schema, rows }
}

async function executedMigrations(): Promise<string[]> {
  return (await raw<{ name: string }>('SELECT name FROM kysely_migration ORDER BY name')).map(r => r.name)
}

// Base à 0023 avec des lignes que 0024 transforme toutes (success + verifying = 1, pending, terminales), et une
// séquence AUTOINCREMENT de deploy_history au-delà du plus grand id (ligne purgée).
async function databaseAt0023WithRows(): Promise<void> {
  for (const file of fs.readdirSync(MIGRATIONS_DIR).filter(f => f.endsWith('.sql') && f < '0024')) {
    fs.copyFileSync(path.join(MIGRATIONS_DIR, file), path.join(tmpDir, file))
  }
  expect((await runMigrationsOn(testDb)).exited).toBe(false)
  const jobs: [string, string, number][] = [['j-ok', 'success', 0], ['j-verif', 'success', 1], ['j-err', 'error', 0], ['j-pend', 'pending', 0], ['j-queue', 'queued', 0]]
  for (const [index, [id, status, verifying]] of jobs.entries()) {
    await sql`
      INSERT INTO deploy_jobs (id, stack_id, stack_name, environment_id, status, started_at, finished_at, verifying)
      VALUES (${id}, ${index + 1}, ${'stack-' + id}, 1, ${status}, '2026-11-01T10:00:00.000Z', '2026-11-01T10:01:00.000Z', ${verifying})
    `.execute(testDb)
  }
  for (const jobId of ['j-ok', 'j-verif', 'j-err', 'purgée']) {
    await sql`
      INSERT INTO deploy_history (stack_name, environment, started_at, status, job_id)
      VALUES ('stack', 'host-a', '2026-11-01T10:00:00.000Z', 'success', ${jobId})
    `.execute(testDb)
  }
  await sql`DELETE FROM deploy_history WHERE job_id = 'purgée'`.execute(testDb)
}

describe('runMigrations : une migration en échec ne laisse aucune trace, enregistrement compris', () => {
  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipkeeper-migration-atomicity-'))
    sqlite = new Database(':memory:')
    sqlite.pragma('foreign_keys = ON')
    testDb = new Kysely<DB>({ dialect: new SqliteDialect({ database: sqlite }) })
    await databaseAt0023WithRows()
    const { logger } = await import('../../logger')
    vi.mocked(logger.fatal).mockClear()
  })

  afterEach(() => {
    sqlite.close()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('copie de 0024 terminée par une instruction en échec : base strictement identique, 0024 non enregistrée', async () => {
    const broken = fs.readFileSync(path.join(MIGRATIONS_DIR, MIGRATION_0024), 'utf-8') + ';\nINSERT INTO table_inexistante (x) VALUES (1);\n'
    fs.writeFileSync(path.join(tmpDir, MIGRATION_0024), broken)
    const before = await snapshot()

    const { exited } = await runMigrationsOn(testDb)

    expect(exited).toBe(true)
    expect(await snapshot()).toEqual(before)
    expect(await executedMigrations()).not.toContain('0024_deploy_tracking_states')
  })

  it('0024 intacte, coupure entre son corps et son enregistrement : base strictement identique', async () => {
    fs.copyFileSync(path.join(MIGRATIONS_DIR, MIGRATION_0024), path.join(tmpDir, MIGRATION_0024))
    const before = await snapshot()

    const { exited } = await runMigrationsOn(testDb.withPlugin(failMigrationRecord))

    expect(exited).toBe(true)
    expect(await snapshot()).toEqual(before)
  })

  it('après cette coupure, le démarrage suivant applique 0024 normalement (rien à réparer à la main)', async () => {
    fs.copyFileSync(path.join(MIGRATIONS_DIR, MIGRATION_0024), path.join(tmpDir, MIGRATION_0024))
    await runMigrationsOn(testDb.withPlugin(failMigrationRecord))

    const { exited } = await runMigrationsOn(testDb)

    expect(exited).toBe(false)
    expect(await executedMigrations()).toContain('0024_deploy_tracking_states')
    expect(await raw<{ id: string; status: string }>('SELECT id, status FROM deploy_jobs ORDER BY id')).toEqual([
      { id: 'j-err', status: 'error' }, { id: 'j-ok', status: 'success' }, { id: 'j-pend', status: 'interrupted' },
      { id: 'j-queue', status: 'queued' }, { id: 'j-verif', status: 'unknown' },
    ])
  })

  it('migrations en attente successives : chacune est sa propre transaction, celles d\'avant l\'échec restent appliquées', async () => {
    fs.copyFileSync(path.join(MIGRATIONS_DIR, MIGRATION_0024), path.join(tmpDir, MIGRATION_0024))
    fs.writeFileSync(path.join(tmpDir, '0025_broken.sql'), 'CREATE TABLE t25 (id INTEGER);\nINSERT INTO table_inexistante (x) VALUES (1);\n')

    const { exited } = await runMigrationsOn(testDb)

    expect(exited).toBe(true)
    const executed = await executedMigrations()
    expect(executed).toContain('0024_deploy_tracking_states')
    expect(executed).not.toContain('0025_broken')
    expect(await raw('SELECT name FROM sqlite_master WHERE name IN (\'deploy_job_services\', \'t25\')')).toEqual([{ name: 'deploy_job_services' }])
  })
})
