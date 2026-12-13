import { Router } from 'express'
import { z } from 'zod'
import { requireAuth } from '../middleware/auth'
import { asyncRoute } from '../utils/asyncHandler'
import { runScan, isScanRunning } from '../services/scanner'

export const scanRouter = Router()

const bodySchema = z.object({
  environmentId: z.number().int().positive().optional(),
})

scanRouter.post('/scan', requireAuth(['operator']), asyncRoute(async (req, res) => {
  if (isScanRunning()) {
    res.status(409).json({ error: 'SCAN_IN_PROGRESS' })
    return
  }

  const parsed = bodySchema.safeParse(req.body ?? {})
  if (!parsed.success) {
    res.status(400).json({ error: 'Validation failed', issues: parsed.error.issues })
    return
  }

  const { environmentId } = parsed.data
  const result = environmentId === undefined
    ? await runScan('manual', req.user!.username)
    : await runScan('manual', req.user!.username, environmentId)

  res.json(result)
}))
