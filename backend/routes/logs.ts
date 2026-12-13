import { Router } from 'express'
import { z } from 'zod'
import { requireAuth } from '../middleware/auth'
import { asyncRoute } from '../utils/asyncHandler'
import { db } from '../db/client'
import { purgeOldLogs } from '../services/scanner'

export const logsRouter = Router()

const logsQuerySchema = z.object({
  type: z.enum(['scan', 'deploy']).optional(),
  limit: z.coerce.number().int().positive().max(200).optional().default(50),
  actor: z.string().min(1).optional(),
})

// GET /api/logs?type=scan|deploy&limit=50&actor=username
logsRouter.get('/logs', requireAuth(['viewer']), asyncRoute(async (req, res) => {
  const parsed = logsQuerySchema.safeParse(req.query)
  if (!parsed.success) {
    res.status(400).json({ error: 'Validation failed', issues: parsed.error.issues })
    return
  }
  const { type, limit, actor } = parsed.data

  const results: Array<{
    id: number | string
    type: 'scan' | 'deploy'
    environment: string
    status: string
    started_at: string
    finished_at: string | null
    actor: string | null
    details?: Record<string, unknown>
  }> = []

  if (!type || type === 'scan') {
    let query = db
      .selectFrom('scan_history')
      .selectAll()
      .orderBy('started_at', 'desc')
      .limit(limit)
    if (actor) {
      query = query.where('actor', '=', actor)
    }
    const rows = await query.execute()

    for (const r of rows) {
      results.push({
        id: r.id,
        type: 'scan',
        environment: r.environment,
        // En erreur seulement si le sondage n'a pas pu se dérouler pour cet environnement : hors ligne
        // dans Portainer, ou liste des stacks refusée (clé API, exception) - envs_offline, écrit par
        // scanner.ts. Des images en échec laissent le sondage en 'success' : errors les compte
        // (images affichées « Erreur » depuis V1.9 - host-b passait en ERROR pour un 429 n8n).
        status: r.envs_offline > 0 ? 'error' : 'success',
        started_at: r.started_at,
        finished_at: r.finished_at,
        actor: r.actor,
        details: {
          stacks_total: r.stacks_total,
          updates_found: r.updates_found,
          errors: r.errors,
          envs_offline: r.envs_offline,
          triggered_by: r.triggered_by,
        },
      })
    }
  }

  if (!type || type === 'deploy') {
    let query = db
      .selectFrom('deploy_history')
      .selectAll()
      .orderBy('started_at', 'desc')
      .limit(limit)
    if (actor) {
      query = query.where('actor', '=', actor)
    }
    const rows = await query.execute()

    for (const r of rows) {
      results.push({
        id: r.id,
        type: 'deploy',
        environment: r.environment,
        status: r.status,
        started_at: r.started_at,
        finished_at: r.finished_at,
        actor: r.actor,
        details: {
          stack_name: r.stack_name,
          duration_ms: r.duration_ms,
          image_before: r.image_before,
          image_after: r.image_after,
          error_message: r.error_message,
        },
      })
    }
  }

  results.sort((a, b) => b.started_at.localeCompare(a.started_at))
  res.json(results.slice(0, limit))
}))

// GET /api/logs/actors - distinct actor values across both tables, for the filter dropdown
logsRouter.get('/logs/actors', requireAuth(['viewer']), asyncRoute(async (_req, res) => {
  const [scanActors, deployActors] = await Promise.all([
    db.selectFrom('scan_history').select('actor').distinct().where('actor', 'is not', null).execute(),
    db.selectFrom('deploy_history').select('actor').distinct().where('actor', 'is not', null).execute(),
  ])

  const actors = [...new Set([...scanActors, ...deployActors].map(r => r.actor).filter((a): a is string => a !== null))].sort()
  res.json(actors)
}))

// DELETE /api/logs - admin, purge entries older than retention_days
logsRouter.delete('/logs', requireAuth(['admin']), asyncRoute(async (_req, res) => {
  const row = await db
    .selectFrom('preferences')
    .select('value')
    .where('key', '=', 'logs.retention_days')
    .executeTakeFirst()

  const retentionDays = parseInt(row?.value ?? '90', 10) || 90
  const before = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000).toISOString()

  const deleted = await purgeOldLogs(retentionDays)
  res.json({ deleted, before })
}))
