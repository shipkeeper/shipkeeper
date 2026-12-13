import { sql, type Kysely } from 'kysely'
import { db, runMigrations } from './client'
import { logger } from '../logger'
import type { DB } from './schema'

// Applique les migrations en attente à DB_PATH, et rien d'autre : ni serveur HTTP, ni planificateur, ni file de
// hissage, ni appel à Portainer ou à un registre (seuls db/client et le logger sont chargés). Sert à répéter une
// migration sur une copie de la base de production, dans un conteneur jetable sans réseau. Le relevé avant et
// après est en lecture seule.

export interface DatabaseReport {
  integrityCheck: string[]
  lastMigration: string | null
  deployJobsByStatus: Record<string, number>
  deployHistoryByStatus: Record<string, number>
}

async function tableExists(target: Kysely<DB>, name: string): Promise<boolean> {
  const { rows } = await sql<{ n: number }>`SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = ${name}`.execute(target)
  return (rows[0]?.n ?? 0) > 0
}

async function countByStatus(target: Kysely<DB>, table: 'deploy_jobs' | 'deploy_history'): Promise<Record<string, number>> {
  if (!(await tableExists(target, table))) return {}
  const { rows } = await sql<{ status: string; n: number }>`
    SELECT status, COUNT(*) AS n FROM ${sql.table(table)} GROUP BY status ORDER BY status
  `.execute(target)
  return Object.fromEntries(rows.map(r => [r.status, r.n]))
}

export async function databaseReport(target: Kysely<DB>): Promise<DatabaseReport> {
  const integrity = await sql<{ integrity_check: string }>`PRAGMA integrity_check`.execute(target)
  let lastMigration: string | null = null
  if (await tableExists(target, 'kysely_migration')) {
    const { rows } = await sql<{ name: string }>`SELECT name FROM kysely_migration ORDER BY name DESC LIMIT 1`.execute(target)
    lastMigration = rows[0]?.name ?? null
  }
  return {
    integrityCheck: integrity.rows.map(r => r.integrity_check),
    lastMigration,
    deployJobsByStatus: await countByStatus(target, 'deploy_jobs'),
    deployHistoryByStatus: await countByStatus(target, 'deploy_history'),
  }
}

// Une migration en échec termine le processus en code 1 (runMigrations : FATAL E008), sans relevé « après ».
export async function migrateOnly(migrationsDir?: string, target: Kysely<DB> = db): Promise<{ before: DatabaseReport; after: DatabaseReport }> {
  const before = await databaseReport(target)
  logger.info({ report: before }, 'Migrations only: database before')
  await runMigrations(migrationsDir, target)
  const after = await databaseReport(target)
  logger.info({ report: after }, 'Migrations only: database after')
  return { before, after }
}
