import { Router } from 'express'
import { z } from 'zod'
import { requireAuth } from '../middleware/auth'
import { validate } from '../middleware/validate'
import { asyncRoute } from '../utils/asyncHandler'
import { triggerRecheck } from '../services/staleRecheck'

export const imagesRouter = Router()

const recheckBodySchema = z.object({
  imageName: z.string().min(1),
  environmentId: z.number().int().positive(),
})

// Manual "recheck now" - lets an operator force the same cycle the staleRecheck cron runs
// (backend/services/staleRecheck.ts), instead of waiting up to 5 minutes for the next tick.
imagesRouter.post(
  '/images/recheck',
  requireAuth(['operator']),
  validate(recheckBodySchema),
  asyncRoute(async (req, res) => {
    const { imageName, environmentId } = req.body as z.infer<typeof recheckBodySchema>

    // A manual click bypasses the automatic cycle on purpose - a failed attempt here
    // doesn't consume the stale_retry_count budget the cron alone manages (see staleRecheck.ts).
    const trigger = await triggerRecheck(imageName, environmentId, { countsTowardBudget: false })

    if (trigger === 'already-in-progress') {
      res.status(409).json({ error: 'RECHECK_IN_PROGRESS' })
      return
    }

    res.json({ status: 'done' })
  })
)
