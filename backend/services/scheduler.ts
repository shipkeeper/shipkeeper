import cron, { type ScheduledTask } from 'node-cron'
import { db } from '../db/client'
import { logger } from '../logger'
import { runScan } from './scanner'
import { describeError } from '../lib/describeError'

let currentTask: ScheduledTask | null = null

// Sondage déclenché par le cron. Toute erreur est absorbée ici : la fonction de rappel du cron
// n'attend pas la promesse, et une promesse rejetée non gérée arrête le processus Node
// (Portainer injoignable au moment du sondage = ShipKeeper arrêté jusqu'au redémarrage).
async function runScheduledScan(): Promise<void> {
  try {
    await runScan('cron', 'Scheduler')
  } catch (err) {
    if (err instanceof Error && err.message === 'SCAN_IN_PROGRESS') {
      logger.info('Scheduled scan skipped - another scan is already running')
      return
    }
    logger.error({ err: (err as Error).message, cause: describeError(err) }, 'Scheduled scan failed')
  }
}

async function getCronExpr(): Promise<string> {
  const row = await db
    .selectFrom('preferences')
    .select('value')
    .where('key', '=', 'scheduler.cron')
    .executeTakeFirst()

  return (row?.value ?? '"0 23 * * 0"').replace(/^"|"$/g, '')
}

async function purgeExpiredSessions(): Promise<void> {
  try {
    const result = await db
      .deleteFrom('user_sessions')
      .where(eb => eb.or([
        eb('expires_at', '<', new Date().toISOString()),
        eb('revoked_at', 'is not', null),
      ]))
      .executeTakeFirst()
    logger.info({ deleted: Number(result.numDeletedRows) }, 'Expired sessions purged')
  } catch (err) {
    logger.error({ err: (err as Error).message }, 'Failed to purge expired sessions')
  }
}

export async function initScheduler(): Promise<void> {
  const expr = await getCronExpr()

  await purgeExpiredSessions()

  if (!cron.validate(expr)) {
    logger.warn({ expr }, 'Invalid cron expression in preferences - scheduler not started')
    return
  }

  currentTask = cron.schedule(expr, () => {
    void runScheduledScan()
  })

  // Daily session cleanup at midnight (fixed - not affected by restartScheduler)
  cron.schedule('0 0 * * *', () => {
    void purgeExpiredSessions()
  })

  logger.info({ expr }, 'Scheduler started')
}

export function restartScheduler(newExpr: string): void {
  // node-cron 4 type stop() en `void | Promise<void>` ; pour une tâche inline (notre cas)
  // l'arrêt est synchrone (dist/_shared.cjs, InlineScheduledTask.stop) - rien à attendre.
  void currentTask?.stop()

  if (!cron.validate(newExpr)) {
    logger.warn({ newExpr }, 'Invalid cron expression - scheduler stopped')
    currentTask = null
    return
  }

  currentTask = cron.schedule(newExpr, () => {
    void runScheduledScan()
  })

  logger.info({ expr: newExpr }, 'Scheduler restarted with new expression')
}
