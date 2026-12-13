import { Router, type Response } from 'express'
import { requireAuth } from '../middleware/auth'
import { asyncRoute } from '../utils/asyncHandler'
import { validate } from '../middleware/validate'
import { db } from '../db/client'
import { restartScheduler } from '../services/scheduler'
import {
  notificationsUpdateSchema,
  schedulerUpdateSchema,
  staleRecheckUpdateSchema,
  logsUpdateSchema,
  type Settings,
  type NotificationsUpdate,
  type SchedulerUpdate,
  type StaleRecheckUpdate,
  type LogsUpdate,
} from '../schemas/settings.schema'

export const settingsRouter = Router()

async function getAllPrefs(): Promise<Record<string, string>> {
  const rows = await db.selectFrom('preferences').select(['key', 'value']).execute()
  return Object.fromEntries(rows.map(r => [r.key, r.value]))
}

function buildSettings(prefs: Record<string, string>): Settings {
  const str = (key: string, fallback: string) => (prefs[key] ?? `"${fallback}"`).replace(/^"|"$/g, '')
  const num = (key: string, fallback: number) => {
    const v = parseInt(prefs[key] ?? String(fallback), 10)
    return isNaN(v) ? fallback : v
  }
  const bool = (key: string, fallback: boolean) => {
    const v = prefs[key]
    if (v === undefined) return fallback
    return v === 'true'
  }

  return {
    cron: str('scheduler.cron', '0 23 * * 0'),
    logRetention: num('logs.retention_days', 90),
    staleRetryMaxAttempts: num('deploy.stale_retry_max_attempts', 12),
    notifications: {
      ntfy: {
        enabled: bool('notifications.ntfy.enabled', false),
      },
    },
  }
}

// GET /api/settings - viewer+
settingsRouter.get('/', requireAuth(['viewer']), asyncRoute(async (_req, res) => {
  const prefs = await getAllPrefs()
  res.json(buildSettings(prefs))
}))

async function persistPrefs(updates: Array<{ key: string; value: string }>): Promise<void> {
  const now = new Date().toISOString()
  for (const { key, value } of updates) {
    await db
      .insertInto('preferences')
      .values({ key, value, updated_at: now })
      .onConflict(oc => oc.column('key').doUpdateSet({ value, updated_at: now }))
      .execute()
  }
}

async function respondWithSettings(res: Response): Promise<void> {
  const prefs = await getAllPrefs()
  res.json(buildSettings(prefs))
}

// PUT /api/settings/notifications - operator+
settingsRouter.put(
  '/notifications',
  requireAuth(['operator']),
  validate(notificationsUpdateSchema),
  asyncRoute(async (req, res) => {
    const body = req.body as NotificationsUpdate
    await persistPrefs([
      { key: 'notifications.ntfy.enabled', value: String(body.notifications.ntfy.enabled) },
    ])
    await respondWithSettings(res)
  })
)

// PUT /api/settings/scheduler - operator+
settingsRouter.put(
  '/scheduler',
  requireAuth(['operator']),
  validate(schedulerUpdateSchema),
  asyncRoute(async (req, res) => {
    const body = req.body as SchedulerUpdate
    await persistPrefs([{ key: 'scheduler.cron', value: JSON.stringify(body.cron) }])
    restartScheduler(body.cron)
    await respondWithSettings(res)
  })
)

// PUT /api/settings/stale-recheck - operator+
settingsRouter.put(
  '/stale-recheck',
  requireAuth(['operator']),
  validate(staleRecheckUpdateSchema),
  asyncRoute(async (req, res) => {
    const body = req.body as StaleRecheckUpdate
    await persistPrefs([{ key: 'deploy.stale_retry_max_attempts', value: String(body.staleRetryMaxAttempts) }])
    await respondWithSettings(res)
  })
)

// PUT /api/settings/logs - admin
settingsRouter.put(
  '/logs',
  requireAuth(['admin']),
  validate(logsUpdateSchema),
  asyncRoute(async (req, res) => {
    const body = req.body as LogsUpdate
    await persistPrefs([{ key: 'logs.retention_days', value: String(body.logRetention) }])
    await respondWithSettings(res)
  })
)
