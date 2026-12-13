import { Router } from 'express'
import { z } from 'zod'
import { asyncRoute } from '../utils/asyncHandler'
import { getStacksForEnvironment, getEnvironmentPlatform, type DiscoveredStack } from '../services/portainer'
import { StacksReadError } from '../lib/stacksReadError'
import { buildStacks } from '../services/stackView'
import { logger } from '../logger'
import type { StacksReadFailedResponse } from '../../shared/types'

export const stacksRouter = Router()

const querySchema = z.object({
  environmentId: z.coerce.number().positive(),
})

stacksRouter.get('/stacks', asyncRoute(async (req, res) => {
  const parsed = querySchema.safeParse(req.query)
  if (!parsed.success) {
    res.status(400).json({ error: 'Validation failed', issues: parsed.error.issues })
    return
  }

  const { environmentId } = parsed.data
  // Independent Portainer reads, run together. The noop catch keeps an early 502 return from leaving
  // the platform read's rejection (refused key) unhandled; awaited below, it still propagates.
  const platformRead = getEnvironmentPlatform(environmentId)
  platformRead.catch(() => undefined)
  let discoveredStacks: DiscoveredStack[]
  try {
    discoveredStacks = await getStacksForEnvironment(environmentId)
  } catch (err) {
    if (!(err instanceof StacksReadError)) throw err
    logger.warn({ environmentId, reason: err.reason }, err.message)
    res.status(502).json({ error: 'STACKS_READ_FAILED', code: 'E022' } satisfies StacksReadFailedResponse)
    return
  }
  const platform = await platformRead ?? undefined

  res.json(await buildStacks(environmentId, discoveredStacks, platform))
}))
