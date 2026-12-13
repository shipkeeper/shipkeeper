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

// Migration 0025 appliquée à une base arrêtée à 0024 (la base de production) : la colonne expected_manifest_digest
// s'ajoute à deploy_job_services, NULL pour les instantanés existants (famille de la config, la règle d'avant 0025).

const MIGRATIONS_DIR = path.join(__dirname, '../../db/migrations')
const MIGRATION_0025 = '0025_deploy_job_services_expected_manifest_digest.sql'

let tmpDir: string
let sqlite: Database.Database
let testDb: Kysely<DB>

async function migrate(): Promise<void> {
  const { runMigrations } = await import('../../db/client')
  const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)
  await runMigrations(tmpDir, testDb)
  expect(exitSpy).not.toHaveBeenCalled()
  exitSpy.mockRestore()
}

async function databaseAt0024(): Promise<void> {
  for (const file of fs.readdirSync(MIGRATIONS_DIR).filter(f => f.endsWith('.sql') && f < '0025')) {
    fs.copyFileSync(path.join(MIGRATIONS_DIR, file), path.join(tmpDir, file))
  }
  await migrate()
}

async function raw<T>(query: string): Promise<T[]> {
  return (await sql.raw<T>(query).execute(testDb)).rows
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipkeeper-migration-0025-'))
  sqlite = new Database(':memory:')
  sqlite.pragma('foreign_keys = ON')
  testDb = new Kysely<DB>({ dialect: new SqliteDialect({ database: sqlite }) })
})

afterEach(() => {
  sqlite.close()
  fs.rmSync(tmpDir, { recursive: true, force: true })
})

describe('migration 0025 : expected_manifest_digest', () => {
  it('instantané existant conservé à l\'identique, expected_manifest_digest NULL ; la colonne accepte un digest', async () => {
    await databaseAt0024()
    await sql`
      INSERT INTO deploy_jobs (id, stack_id, stack_name, environment_id, status, started_at, put_sent_at)
      VALUES ('job-1', 1, 'app', 1, 'verifying', '2026-12-06T10:00:00.000Z', '2026-12-06T10:00:01.000Z')
    `.execute(testDb)
    await sql`
      INSERT INTO deploy_job_services (job_id, container_name, compose_service, container_id_before, image_id_before, expects_change, expected_image_id)
      VALUES ('job-1', 'app-web-1', 'web', 'c-old', 'sha256:old', 1, 'sha256:config-new')
    `.execute(testDb)
    const before = await raw<Record<string, unknown>>('SELECT * FROM deploy_job_services')

    fs.copyFileSync(path.join(MIGRATIONS_DIR, MIGRATION_0025), path.join(tmpDir, MIGRATION_0025))
    await migrate()

    const after = await raw<Record<string, unknown>>('SELECT * FROM deploy_job_services')
    expect(after).toEqual([{ ...before[0], expected_manifest_digest: null }])
    await sql`UPDATE deploy_job_services SET expected_manifest_digest = 'sha256:manifest-new'`.execute(testDb)
    expect(await raw('SELECT expected_manifest_digest FROM deploy_job_services')).toEqual([{ expected_manifest_digest: 'sha256:manifest-new' }])
  })
})
