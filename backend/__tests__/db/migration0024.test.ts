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

// Migration 0024 (conception B, §4) appliquée à une base arrêtée à 0023 : la base de production, dont la
// répartition est reproduite (deploy_jobs : 44 success, 10 error, 1 interrupted ; deploy_history : 44 success,
// 10 error). Le décompte par statut doit être identique avant et après.

const MIGRATIONS_DIR = path.join(__dirname, '../../db/migrations')
const MIGRATION_0024 = '0024_deploy_tracking_states.sql'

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

// Base à 0023 : seules les migrations antérieures à 0024 sont copiées dans le dossier temporaire.
async function databaseAt0023(): Promise<void> {
  for (const file of fs.readdirSync(MIGRATIONS_DIR).filter(f => f.endsWith('.sql') && f < '0024')) {
    fs.copyFileSync(path.join(MIGRATIONS_DIR, file), path.join(tmpDir, file))
  }
  await migrate()
}

async function applyMigration0024(): Promise<void> {
  fs.copyFileSync(path.join(MIGRATIONS_DIR, MIGRATION_0024), path.join(tmpDir, MIGRATION_0024))
  await migrate()
}

async function raw<T>(query: string): Promise<T[]> {
  return (await sql.raw<T>(query).execute(testDb)).rows
}

async function statusCounts(table: 'deploy_jobs' | 'deploy_history'): Promise<Record<string, number>> {
  const rows = await raw<{ status: string; n: number }>(`SELECT status, COUNT(*) AS n FROM ${table} GROUP BY status ORDER BY status`)
  return Object.fromEntries(rows.map(r => [r.status, r.n]))
}

// Insertion en SQL brut : la base est encore au schéma 0023 (colonne verifying), que le type DB ne décrit plus.
async function insertJob(id: string, stackId: number, status: string, verifying: 0 | 1, finishedAt: string | null): Promise<void> {
  await sql`
    INSERT INTO deploy_jobs (id, stack_id, stack_name, environment_id, status, digest_before, error_message, started_at, finished_at, verifying)
    VALUES (${id}, ${stackId}, ${'stack-' + stackId.toString()}, 1, ${status}, ${'sha256:before'}, ${status === 'error' ? 'boom' : null},
            ${'2026-11-01T10:00:00.000Z'}, ${finishedAt}, ${verifying})
  `.execute(testDb)
}

async function insertHistory(jobId: string | null, status: string): Promise<void> {
  await sql`
    INSERT INTO deploy_history (stack_name, environment, started_at, finished_at, duration_ms, status, error_message, image_before, image_after, actor, job_id)
    VALUES ('stack', 'host-a', '2026-11-01T10:00:00.000Z', '2026-11-01T10:01:00.000Z', 60000, ${status}, NULL, 'sha256:before', NULL, 'alice', ${jobId})
  `.execute(testDb)
}

// Répartition de production : 44 success, 10 error, 1 interrupted (tous verifying = 0), et l'historique des
// 54 jobs terminés.
async function seedProductionDistribution(): Promise<void> {
  let stackId = 1
  for (const [status, count] of [['success', 44], ['error', 10], ['interrupted', 1]] as const) {
    for (let i = 0; i < count; i++) {
      const id = `${status}-${i.toString()}`
      await insertJob(id, stackId++, status, 0, '2026-11-01T10:01:00.000Z')
      if (status !== 'interrupted') await insertHistory(id, status)
    }
  }
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipkeeper-migration-0024-'))
  sqlite = new Database(':memory:')
  // Comme en production (db/client.ts) : la cascade de deploy_job_services en dépend.
  sqlite.pragma('foreign_keys = ON')
  testDb = new Kysely<DB>({ dialect: new SqliteDialect({ database: sqlite }) })
})

afterEach(() => {
  sqlite.close()
  fs.rmSync(tmpDir, { recursive: true, force: true })
})

describe('migration 0024 : reprise des lignes de production', () => {
  it('décompte par statut identique avant et après (jobs 44 / 10 / 1, historique 44 / 10)', async () => {
    await databaseAt0023()
    await seedProductionDistribution()

    const jobsBefore = await statusCounts('deploy_jobs')
    const historyBefore = await statusCounts('deploy_history')
    expect(jobsBefore).toEqual({ error: 10, interrupted: 1, success: 44 })
    expect(historyBefore).toEqual({ error: 10, success: 44 })

    await applyMigration0024()

    expect(await statusCounts('deploy_jobs')).toEqual(jobsBefore)
    expect(await statusCounts('deploy_history')).toEqual(historyBefore)
  })

  it('lignes copiées telles quelles : colonnes d\'origine identiques, result_code NULL, notified_at = finished_at', async () => {
    await databaseAt0023()
    await seedProductionDistribution()
    const columns = 'id, stack_id, stack_name, environment_id, status, digest_before, error_message, started_at, finished_at'
    const jobsBefore = await raw<Record<string, unknown>>(`SELECT ${columns} FROM deploy_jobs ORDER BY id`)
    const historyBefore = await raw<Record<string, unknown>>('SELECT * FROM deploy_history ORDER BY id')

    await applyMigration0024()

    expect(await raw(`SELECT ${columns} FROM deploy_jobs ORDER BY id`)).toEqual(jobsBefore)
    const historyAfter = await raw<Record<string, unknown>>('SELECT * FROM deploy_history ORDER BY id')
    expect(historyAfter.map(({ result_code: _code, ...rest }) => rest)).toEqual(historyBefore)
    expect(historyAfter.every(h => h['result_code'] === null)).toBe(true)

    const added = await raw<Record<string, unknown>>(`
      SELECT actor, result_code, put_sent_at, update_date_before, portainer_mode, portainer_deploy_t0, verifying_since,
             notified_at = finished_at AS notified_at_is_finished_at
      FROM deploy_jobs`)
    expect(added).toHaveLength(55)
    for (const row of added) {
      expect(row).toEqual({
        actor: null, result_code: null, put_sent_at: null, update_date_before: null, portainer_mode: null,
        portainer_deploy_t0: null, verifying_since: null, notified_at_is_finished_at: 1,
      })
    }
  })

  it('colonne verifying supprimée, colonnes de l\'étape 3 et 4 présentes', async () => {
    await databaseAt0023()
    await applyMigration0024()
    const names = (await raw<{ name: string }>('SELECT name FROM pragma_table_info(\'deploy_jobs\') ORDER BY cid')).map(c => c.name)
    expect(names).toEqual([
      'id', 'stack_id', 'stack_name', 'environment_id', 'status', 'digest_before', 'error_message', 'started_at', 'finished_at',
      'actor', 'result_code', 'put_sent_at', 'update_date_before', 'portainer_mode', 'portainer_deploy_t0', 'verifying_since', 'notified_at',
    ])
    const history = (await raw<{ name: string }>('SELECT name FROM pragma_table_info(\'deploy_history\') ORDER BY cid')).map(c => c.name)
    expect(history.at(-1)).toBe('result_code')
  })
})

describe('migration 0024 : lignes absentes de la production', () => {
  it('success + verifying = 1 → unknown E027, son historique aussi ; pending → interrupted ; queued et running inchangés', async () => {
    await databaseAt0023()
    await insertJob('cut', 1, 'success', 1, '2026-11-01T10:01:00.000Z')
    await insertHistory('cut', 'success')
    await insertJob('pending', 2, 'pending', 0, null)
    await insertJob('queued', 3, 'queued', 0, null)
    await insertJob('running', 4, 'running', 0, null)

    await applyMigration0024()

    const jobs = await raw<{ id: string; status: string; result_code: string | null; notified_at: string | null }>(
      'SELECT id, status, result_code, notified_at FROM deploy_jobs ORDER BY id')
    expect(jobs).toEqual([
      { id: 'cut', status: 'unknown', result_code: 'E027', notified_at: '2026-11-01T10:01:00.000Z' },
      // Pas de finished_at : notified_at prend started_at, la notification ne sera pas renvoyée.
      { id: 'pending', status: 'interrupted', result_code: null, notified_at: '2026-11-01T10:00:00.000Z' },
      { id: 'queued', status: 'queued', result_code: null, notified_at: null },
      { id: 'running', status: 'running', result_code: null, notified_at: null },
    ])
    expect(await raw('SELECT status, result_code FROM deploy_history')).toEqual([{ status: 'unknown', result_code: 'E027' }])
  })

  it('séquence AUTOINCREMENT de deploy_history conservée : aucun id réattribué après une purge', async () => {
    await databaseAt0023()
    for (let i = 0; i < 5; i++) await insertHistory(null, 'success')
    await raw('DELETE FROM deploy_history WHERE id > 2')

    await applyMigration0024()
    await insertHistory(null, 'success')

    expect((await raw<{ id: number }>('SELECT id FROM deploy_history ORDER BY id')).map(r => r.id)).toEqual([1, 2, 6])
  })

  it('historique vide (jamais écrit) : la migration passe, ids à partir de 1', async () => {
    await databaseAt0023()
    await applyMigration0024()
    await insertHistory(null, 'success')
    expect(await raw('SELECT id FROM deploy_history')).toEqual([{ id: 1 }])
  })
})

describe('migration 0024 : contraintes du nouveau schéma', () => {
  beforeEach(async () => {
    await databaseAt0023()
    await applyMigration0024()
  })

  it.each(['queued', 'running', 'deploying', 'verifying', 'success', 'error', 'unknown', 'interrupted'])('deploy_jobs.status accepte %s', async status => {
    await expect(raw(`INSERT INTO deploy_jobs (id, stack_id, stack_name, environment_id, status) VALUES ('j', 1, 's', 1, '${status}')`)).resolves.toBeDefined()
  })

  it.each(['pending', 'bogus'])('deploy_jobs.status refuse %s', async status => {
    await expect(raw(`INSERT INTO deploy_jobs (id, stack_id, stack_name, environment_id, status) VALUES ('j', 1, 's', 1, '${status}')`)).rejects.toThrow()
  })

  it('deploy_history.status accepte unknown', async () => {
    await expect(insertHistory(null, 'unknown')).resolves.toBeUndefined()
  })

  it.each([
    ['portainer_mode', "'sync'", true], ['portainer_mode', "'async'", true], ['portainer_mode', "'unknown'", true], ['portainer_mode', "'other'", false],
    ['result_code', "'E027'", true], ['result_code', "'PORTAINER_HTTP_ERROR_500'", false],
  ])('deploy_jobs.%s = %s accepté : %s', async (column, value, accepted) => {
    const insert = raw(`INSERT INTO deploy_jobs (id, stack_id, stack_name, environment_id, status, ${column}) VALUES ('j', 1, 's', 1, 'error', ${value})`)
    if (accepted) await expect(insert).resolves.toBeDefined()
    else await expect(insert).rejects.toThrow()
  })

  it.each([
    [['queued', 'running'], false], [['deploying', 'verifying'], false], [['verifying', 'queued'], false],
    [['success', 'queued'], true], [['unknown', 'queued'], true], [['error', 'interrupted'], true],
  ])('idx_one_active_job_per_stack : %j pour la même stack, accepté : %s', async ([first, second], accepted) => {
    await raw(`INSERT INTO deploy_jobs (id, stack_id, stack_name, environment_id, status) VALUES ('a', 7, 's', 1, '${first}')`)
    const insert = raw(`INSERT INTO deploy_jobs (id, stack_id, stack_name, environment_id, status) VALUES ('b', 7, 's', 1, '${second}')`)
    if (accepted) await expect(insert).resolves.toBeDefined()
    else await expect(insert).rejects.toThrow()
  })

  it('deploy_job_services : instantané rattaché à son job, supprimé avec lui (cascade), outcome pending par défaut', async () => {
    await raw("INSERT INTO deploy_jobs (id, stack_id, stack_name, environment_id, status) VALUES ('j', 1, 's', 1, 'running')")
    await testDb.insertInto('deploy_job_services').values({
      job_id: 'j', container_name: 'app-web-1', compose_service: null, container_id_before: 'c-old', image_id_before: 'sha256:old',
      expects_change: 1, expected_image_id: null, container_id_after: null, image_id_after: null,
    }).execute()
    expect(await raw('SELECT outcome FROM deploy_job_services')).toEqual([{ outcome: 'pending' }])

    await raw("DELETE FROM deploy_jobs WHERE id = 'j'")
    expect(await raw('SELECT * FROM deploy_job_services')).toEqual([])
  })

  it('deploy_job_services : job inconnu, expects_change ou outcome hors domaine refusés', async () => {
    await raw("INSERT INTO deploy_jobs (id, stack_id, stack_name, environment_id, status) VALUES ('j', 1, 's', 1, 'running')")
    const insert = (jobId: string, expectsChange: number, outcome: string) => raw(`
      INSERT INTO deploy_job_services (job_id, container_name, container_id_before, image_id_before, expects_change, outcome)
      VALUES ('${jobId}', 'c', 'id', 'img', ${expectsChange.toString()}, '${outcome}')`)
    await expect(insert('missing', 1, 'pending')).rejects.toThrow()
    await expect(insert('j', 2, 'pending')).rejects.toThrow()
    await expect(insert('j', 1, 'bogus')).rejects.toThrow()
    await expect(insert('j', 0, 'not_recreated')).resolves.toBeDefined()
  })
})

// Parité de schéma sur une base produite par les migrations 0001 à 0023 : ce que 0024 ne déclare pas changer est
// identique. Recréer une table (nouvelle table, copie, renommage) perd tout ce que la nouvelle définition ne
// répète pas : une colonne, un type, un NOT NULL, une valeur par défaut, un index, un déclencheur.
describe('migration 0024 : parité du schéma de deploy_jobs et deploy_history', () => {
  interface ColumnInfo { name: string; type: string; notnull: number; dflt_value: string | null; pk: number }

  async function columns(table: string): Promise<Record<string, Omit<ColumnInfo, 'name'>>> {
    const rows = await raw<ColumnInfo & { cid: number }>(`PRAGMA table_info(${table})`)
    return Object.fromEntries(rows.map(({ name, type, notnull, dflt_value, pk }) => [name, { type, notnull, dflt_value, pk }]))
  }

  // Index, déclencheurs et vues liés aux deux tables : rattachés à l'une d'elles, ou qui la nomment dans leur SQL.
  async function relatedObjects(): Promise<{ type: string; name: string; tbl_name: string; sql: string | null }[]> {
    return raw(`
      SELECT type, name, tbl_name, sql FROM sqlite_master
      WHERE type IN ('index', 'trigger', 'view')
        AND (tbl_name IN ('deploy_jobs', 'deploy_history') OR sql LIKE '%deploy_jobs%' OR sql LIKE '%deploy_history%')
      ORDER BY type, name
    `)
  }

  it.each(['deploy_jobs', 'deploy_history'])('%s : toutes les colonnes d\'origine (sauf verifying), mêmes type, NOT NULL, défaut et clé', async table => {
    await databaseAt0023()
    const before = await columns(table)
    expect(Object.keys(before).length).toBeGreaterThan(5)

    await applyMigration0024()

    const after = await columns(table)
    const { verifying: _removed, ...expected } = before
    for (const [name, info] of Object.entries(expected)) {
      expect({ name, ...after[name] }).toEqual({ name, ...info })
    }
    expect(after['verifying']).toBeUndefined()
  })

  it('index, déclencheurs et vues : seul idx_one_active_job_per_stack (et l\'index implicite de la clé TEXT), avec sa nouvelle condition', async () => {
    await databaseAt0023()
    const before = await relatedObjects()
    expect(before).toEqual([
      { type: 'index', name: 'idx_one_active_job_per_stack', tbl_name: 'deploy_jobs', sql: expect.stringContaining("OR (status = 'success' AND verifying = 1)") },
      { type: 'index', name: 'sqlite_autoindex_deploy_jobs_1', tbl_name: 'deploy_jobs', sql: null },
    ])

    await applyMigration0024()

    const after = await relatedObjects()
    expect(after).toEqual([
      { type: 'index', name: 'idx_one_active_job_per_stack', tbl_name: 'deploy_jobs', sql: expect.stringContaining("WHERE status IN ('queued', 'running', 'deploying', 'verifying')") },
      { type: 'index', name: 'sqlite_autoindex_deploy_jobs_1', tbl_name: 'deploy_jobs', sql: null },
    ])
    expect(after[0]?.sql).toContain('ON deploy_jobs(stack_id)')
    expect(after[0]?.sql).toMatch(/^CREATE UNIQUE INDEX/)
  })
})
