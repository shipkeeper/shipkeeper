import { vi, describe, it, expect, beforeAll, afterEach } from 'vitest'
import { Kysely, SqliteDialect, sql } from 'kysely'
import Database from 'better-sqlite3'
import { randomUUID } from 'node:crypto'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import type { DB } from '../../db/schema'

vi.mock('../../config/env', () => ({
  env: { DB_PATH: ':memory:' },
}))

vi.mock('../../logger', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
    debug: vi.fn(),
  },
}))

describe('migrations SQLite', () => {
  beforeAll(async () => {
    const { runMigrations } = await import('../../db/client')
    await runMigrations()
  })

  it("s'appliquent sans erreur sur une DB :memory:", async () => {
    const { db } = await import('../../db/client')
    const prefs = await db.selectFrom('preferences').selectAll().execute()
    expect(prefs.length).toBeGreaterThan(0)
  })

  it('crée exactement 8 tables', async () => {
    const { db } = await import('../../db/client')
    type Row = { name: string }
    const result = await sql<Row>`
      SELECT name FROM sqlite_master
      WHERE type = 'table'
        AND name NOT LIKE 'sqlite_%'
        AND name NOT LIKE 'kysely_%'
      ORDER BY name
    `.execute(db)

    const names = result.rows.map(r => r.name)
    expect(names).toHaveLength(8)
    expect(names).toEqual([
      'deploy_history',
      'deploy_job_services',
      'deploy_jobs',
      'image_digest_cache',
      'preferences',
      'scan_history',
      'user_sessions',
      'users',
    ])
  })

  it('UNIQUE INDEX : refuse deux jobs actifs pour le même stack', async () => {
    const { db } = await import('../../db/client')
    await db
      .insertInto('deploy_jobs')
      .values({
        id: 'j1',
        stack_id: 99,
        stack_name: 'teststack',
        environment_id: 1,
        status: 'queued',
        digest_before: null,
        error_message: null,
        started_at: null,
        finished_at: null,
      })
      .execute()

    await expect(
      db
        .insertInto('deploy_jobs')
        .values({
          id: 'j2',
          stack_id: 99,
          stack_name: 'teststack',
          environment_id: 1,
          status: 'running',
          digest_before: null,
          error_message: null,
          started_at: null,
          finished_at: null,
        })
        .execute()
    ).rejects.toThrow()
  })

  it('runMigrations est idempotente (déjà à jour)', async () => {
    const { runMigrations } = await import('../../db/client')
    const { logger } = await import('../../logger')
    await runMigrations()
    expect(logger.info).toHaveBeenCalledWith('Database schema up to date')
  })

  it('UNIQUE INDEX : autorise plusieurs jobs terminés pour le même stack', async () => {
    const { db } = await import('../../db/client')
    await db
      .insertInto('deploy_jobs')
      .values({
        id: 'j3',
        stack_id: 88,
        stack_name: 'otherstack',
        environment_id: 1,
        status: 'success',
        digest_before: null,
        error_message: null,
        started_at: null,
        finished_at: null,
      })
      .execute()

    await expect(
      db
        .insertInto('deploy_jobs')
        .values({
          id: 'j4',
          stack_id: 88,
          stack_name: 'otherstack',
          environment_id: 1,
          status: 'error',
          digest_before: null,
          error_message: null,
          started_at: null,
          finished_at: null,
        })
        .execute()
    ).resolves.not.toThrow()
  })

  it("UNIQUE INDEX (migration 0024) : refuse un second job pour le même stack tant que le premier est en verifying", async () => {
    const { db } = await import('../../db/client')
    await db
      .insertInto('deploy_jobs')
      .values({
        id: 'j5',
        stack_id: 77,
        stack_name: 'verifyingstack',
        environment_id: 1,
        status: 'verifying',
        digest_before: null,
        error_message: null,
        started_at: null,
        finished_at: null,
      })
      .execute()

    await expect(
      db
        .insertInto('deploy_jobs')
        .values({
          id: 'j6',
          stack_id: 77,
          stack_name: 'verifyingstack',
          environment_id: 1,
          status: 'queued',
          digest_before: null,
          error_message: null,
          started_at: null,
          finished_at: null,
        })
        .execute()
    ).rejects.toThrow()
  })

  it("UNIQUE INDEX (migration 0024) : autorise un second job pour le même stack une fois le premier passé de verifying à success (garde relâché)", async () => {
    const { db } = await import('../../db/client')
    await db
      .insertInto('deploy_jobs')
      .values({
        id: 'j7',
        stack_id: 66,
        stack_name: 'releasedstack',
        environment_id: 1,
        status: 'success',
        digest_before: null,
        error_message: null,
        started_at: null,
        finished_at: null,
      })
      .execute()

    await expect(
      db
        .insertInto('deploy_jobs')
        .values({
          id: 'j8',
          stack_id: 66,
          stack_name: 'releasedstack',
          environment_id: 1,
          status: 'queued',
          digest_before: null,
          error_message: null,
          started_at: null,
          finished_at: null,
        })
        .execute()
    ).resolves.not.toThrow()
  })

  it('CHECK resolution_status (migration 0011) : accepte les trois valeurs légales, rejette une 4ᵉ valeur', async () => {
    const { db } = await import('../../db/client')

    for (const status of ['local', 'unresolved', 'registry_error'] as const) {
      await expect(
        db
          .insertInto('image_digest_cache')
          .values({ image_name: `check-test-${status}`, environment_id: 1, resolution_status: status })
          .execute()
      ).resolves.not.toThrow()
    }

    // Deliberately bypasses the Kysely column type (which only allows the three legal
    // literals) via raw SQL - the point of this assertion is the runtime CHECK constraint
    // itself, not TypeScript's compile-time narrowing.
    await expect(
      sql`INSERT INTO image_digest_cache (image_name, environment_id, resolution_status) VALUES ('check-test-bogus', 1, 'bogus')`.execute(
        db
      )
    ).rejects.toThrow()
  })

  it('CHECK resolved_registry (migration 0011) : accepte une valeur ImageOriginKind connue, rejette un hostname non reconnu', async () => {
    const { db } = await import('../../db/client')

    await expect(
      db
        .insertInto('image_digest_cache')
        .values({ image_name: 'check-test-resolved-registry', environment_id: 1, resolved_registry: 'ghcr' })
        .execute()
    ).resolves.not.toThrow()

    await expect(
      sql`INSERT INTO image_digest_cache (image_name, environment_id, resolved_registry) VALUES ('check-test-harbor', 1, 'harbor')`.execute(
        db
      )
    ).rejects.toThrow()
  })
})

describe('SqlFileMigrationProvider - sécurité du parseur et atomicité transactionnelle', () => {
  let tmpDir: string

  afterEach(() => {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('un ";" à l\'intérieur d\'une ligne "--" ne fragmente pas le statement SQL suivant', async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipkeeper-migration-test-'))
    fs.writeFileSync(
      path.join(tmpDir, '0001_fixture.sql'),
      [
        '-- explanation with a semicolon; right here in the prose, on purpose',
        'CREATE TABLE test_a (id INTEGER);',
        'CREATE TABLE test_b (id INTEGER);',
      ].join('\n')
    )

    const { SqlFileMigrationProvider } = await import('../../db/client')
    const provider = new SqlFileMigrationProvider(tmpDir)
    const migrations = await provider.getMigrations()

    const sqlite = new Database(':memory:')
    const testDb = new Kysely<unknown>({ dialect: new SqliteDialect({ database: sqlite }) })

    // Would throw "SqliteError: near ... syntax error" under the old split(';')-before-filter
    // parser - the comment's ';' used to fragment the SQL before '--' lines were stripped.
    await expect(migrations['0001_fixture'].up(testDb)).resolves.not.toThrow()

    const result = await sql<{ name: string }>`
      SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name
    `.execute(testDb)
    expect(result.rows.map(r => r.name)).toEqual(['test_a', 'test_b'])

    sqlite.close()
  })

  it('une migration à deux instructions dont la seconde échoue est intégralement annulée (rollback réel, pas d\'état partiel)', async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipkeeper-migration-test-'))
    fs.writeFileSync(
      path.join(tmpDir, '0001_fixture.sql'),
      [
        '-- first statement succeeds, second is deliberately invalid (duplicate table name)',
        'CREATE TABLE test_c (id INTEGER);',
        'CREATE TABLE test_c (id INTEGER);',
      ].join('\n')
    )

    const { SqlFileMigrationProvider } = await import('../../db/client')
    const provider = new SqlFileMigrationProvider(tmpDir)
    const migrations = await provider.getMigrations()

    const sqlite = new Database(':memory:')
    const testDb = new Kysely<unknown>({ dialect: new SqliteDialect({ database: sqlite }) })

    await expect(migrations['0001_fixture'].up(testDb)).rejects.toThrow()

    // The critical assertion: test_c must NOT exist at all - if the first CREATE TABLE
    // had survived without the transaction wrapping, this table would be present despite
    // the migration having failed overall. Real rollback means neither statement's effect
    // persists.
    const result = await sql<{ name: string }>`
      SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'test_c'
    `.execute(testDb)
    expect(result.rows).toHaveLength(0)

    sqlite.close()
  })

  it('une migration qui échoue fait toujours planter le démarrage (FATAL + process.exit(1)), jamais un démarrage dégradé silencieux', async () => {
    // A fresh, unmigrated Kysely instance - the shared `db` singleton already has the real
    // migrations 0001-0009 recorded as executed (from the first describe block's beforeAll),
    // and Kysely's Migrator requires its provider to still know about every migration ever
    // recorded against a given db, so pointing a fixture-only provider at that singleton
    // throws "corrupted migrations: ... is missing" before anything under test even runs.
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipkeeper-migration-test-'))
    fs.writeFileSync(path.join(tmpDir, '0001_ok.sql'), 'CREATE TABLE ok_table (id INTEGER);')
    fs.writeFileSync(
      path.join(tmpDir, '0002_broken.sql'),
      ['CREATE TABLE broken_table (id INTEGER);', 'CREATE TABLE broken_table (id INTEGER);'].join('\n')
    )

    const sqlite = new Database(':memory:')
    const freshDb = new Kysely<unknown>({ dialect: new SqliteDialect({ database: sqlite }) })

    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)

    const { runMigrations } = await import('../../db/client')
    const { logger } = await import('../../logger')

    await runMigrations(tmpDir, freshDb)

    expect(logger.fatal).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.anything() }),
      'Database migration failed - cannot start (see docs/errors.md#e008)'
    )
    expect(exitSpy).toHaveBeenCalledWith(1)

    // Not a silently degraded start: the FIRST migration (0001_ok, its own transaction)
    // committed successfully before 0002_broken failed and rolled back - matching "chaque
    // migration est une transaction" (spécification interne). Confirms partial progress is
    // preserved per-migration, while the failing migration leaves no partial trace.
    const tables = await sql<{ name: string }>`
      SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('ok_table', 'broken_table')
    `.execute(freshDb)
    expect(tables.rows.map(r => r.name)).toEqual(['ok_table'])

    exitSpy.mockRestore()
    sqlite.close()
  })
})

describe('hasPendingMigrations - utilisée par db/backup.ts pour gater le backup pré-migration', () => {
  let tmpDir: string

  afterEach(() => {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('toutes les migrations déjà exécutées → false', async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipkeeper-pending-migrations-test-'))
    fs.writeFileSync(path.join(tmpDir, '0001_ok.sql'), 'CREATE TABLE ok_table (id INTEGER);')

    const sqlite = new Database(':memory:')
    const freshDb = new Kysely<unknown>({ dialect: new SqliteDialect({ database: sqlite }) })

    const { runMigrations, hasPendingMigrations } = await import('../../db/client')
    await runMigrations(tmpDir, freshDb)

    await expect(hasPendingMigrations(tmpDir, freshDb as unknown as Kysely<DB>)).resolves.toBe(false)

    sqlite.close()
  })

  it('au moins une migration en attente (jamais exécutée) → true', async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipkeeper-pending-migrations-test-'))
    fs.writeFileSync(path.join(tmpDir, '0001_ok.sql'), 'CREATE TABLE ok_table (id INTEGER);')

    const sqlite = new Database(':memory:')
    const freshDb = new Kysely<unknown>({ dialect: new SqliteDialect({ database: sqlite }) })

    // Never migrated - 0001_ok has no recorded executedAt.
    const { hasPendingMigrations } = await import('../../db/client')

    await expect(hasPendingMigrations(tmpDir, freshDb as unknown as Kysely<DB>)).resolves.toBe(true)

    sqlite.close()
  })

  it('dossier de migrations vide (migrationsDir mal configuré) → false, some() sur liste vide', async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipkeeper-pending-migrations-test-'))
    // No .sql files written - SqlFileMigrationProvider.getMigrations() returns an empty record.

    const sqlite = new Database(':memory:')
    const freshDb = new Kysely<unknown>({ dialect: new SqliteDialect({ database: sqlite }) })

    const { hasPendingMigrations } = await import('../../db/client')

    await expect(hasPendingMigrations(tmpDir, freshDb as unknown as Kysely<DB>)).resolves.toBe(false)

    sqlite.close()
  })
})

describe('getPreference', () => {
  // La DB :memory: du singleton `db` est partagée par tout ce fichier de test, sans reset
  // entre `it()` (contrairement aux describes ci-dessus, qui créent chacun leur propre DB
  // jetable) - une clé littérale fixe pour "clé absente" resterait verte par accident si un
  // test futur venait un jour à insérer exactement cette clé avant celui-ci dans l'ordre
  // d'exécution. randomUUID() élimine la classe de collision, indépendamment de l'ordre.
  it('clé existante → retourne la valeur stockée telle quelle', async () => {
    const { db, getPreference } = await import('../../db/client')
    const key = `get-preference-test.${randomUUID()}`

    await db
      .insertInto('preferences')
      .values({ key, value: 'stored-value', updated_at: new Date().toISOString() })
      .execute()

    await expect(getPreference(key)).resolves.toBe('stored-value')
  })

  it('clé absente → retourne null', async () => {
    const { getPreference } = await import('../../db/client')
    const key = `get-preference-test.${randomUUID()}`

    await expect(getPreference(key)).resolves.toBeNull()
  })
})
