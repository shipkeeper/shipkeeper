import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest'
import { Kysely, SqliteDialect, sql } from 'kysely'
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

// Répétition d'une migration (docs/dev/migration-rehearsal.md) : relevé avant et après, migrations appliquées.

const MIGRATIONS_DIR = path.join(__dirname, '../../db/migrations')

let tmpDir: string
let sqlite: Database.Database
let testDb: Kysely<DB>

function copyMigrations(filter: (file: string) => boolean): void {
  for (const file of fs.readdirSync(MIGRATIONS_DIR).filter(f => f.endsWith('.sql') && filter(f))) {
    fs.copyFileSync(path.join(MIGRATIONS_DIR, file), path.join(tmpDir, file))
  }
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipkeeper-migrate-only-'))
  sqlite = new Database(':memory:')
  sqlite.pragma('foreign_keys = ON')
  testDb = new Kysely<DB>({ dialect: new SqliteDialect({ database: sqlite }) })
})

afterEach(() => {
  sqlite.close()
  fs.rmSync(tmpDir, { recursive: true, force: true })
})

describe('migrateOnly', () => {
  it('base vide : relevé avant sans migration ni table, puis toutes les migrations appliquées', async () => {
    copyMigrations(() => true)
    const { migrateOnly } = await import('../../db/migrateOnly')

    const { before, after } = await migrateOnly(tmpDir, testDb)

    expect(before).toEqual({ integrityCheck: ['ok'], lastMigration: null, deployJobsByStatus: {}, deployHistoryByStatus: {} })
    expect(after).toEqual({ integrityCheck: ['ok'], lastMigration: '0025_deploy_job_services_expected_manifest_digest', deployJobsByStatus: {}, deployHistoryByStatus: {} })
  })

  it('base à 0023 : décompte par statut et dernière migration, avant et après 0024', async () => {
    copyMigrations(f => f < '0024')
    const { migrateOnly } = await import('../../db/migrateOnly')
    await migrateOnly(tmpDir, testDb)
    await sql`
      INSERT INTO deploy_jobs (id, stack_id, stack_name, environment_id, status, verifying)
      VALUES ('a', 1, 's1', 1, 'success', 0), ('b', 2, 's2', 1, 'success', 1), ('c', 3, 's3', 1, 'error', 0)
    `.execute(testDb)
    await sql`
      INSERT INTO deploy_history (stack_name, environment, started_at, status, job_id)
      VALUES ('s1', 'host-a', '2026-11-01T10:00:00.000Z', 'success', 'a'), ('s2', 'host-a', '2026-11-01T10:00:00.000Z', 'success', 'b')
    `.execute(testDb)
    copyMigrations(f => f >= '0024')

    const { before, after } = await migrateOnly(tmpDir, testDb)

    expect(before).toEqual({
      integrityCheck: ['ok'], lastMigration: '0023_image_digest_cache_remote_tag_digest',
      deployJobsByStatus: { error: 1, success: 2 }, deployHistoryByStatus: { success: 2 },
    })
    expect(after).toEqual({
      integrityCheck: ['ok'], lastMigration: '0025_deploy_job_services_expected_manifest_digest',
      deployJobsByStatus: { error: 1, success: 1, unknown: 1 }, deployHistoryByStatus: { success: 1, unknown: 1 },
    })
  })

  it('le relevé est en lecture seule : aucune migration enregistrée, aucune table créée', async () => {
    const { databaseReport } = await import('../../db/migrateOnly')

    await databaseReport(testDb)

    expect((await sql<{ name: string }>`SELECT name FROM sqlite_master`.execute(testDb)).rows).toEqual([])
  })
})
