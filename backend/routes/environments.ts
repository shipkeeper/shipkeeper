import { Router } from 'express'
import { getEnvironments } from '../services/portainer'
import { asyncRoute } from '../utils/asyncHandler'

export const environmentsRouter = Router()

environmentsRouter.get('/', asyncRoute(async (_req, res) => {
  const environments = await getEnvironments()
  res.json(environments)
}))
