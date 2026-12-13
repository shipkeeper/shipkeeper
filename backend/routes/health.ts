import { Router } from 'express'
import type { Request, Response } from 'express'
import { requireAuth } from '../middleware/auth'
import { asyncRoute } from '../utils/asyncHandler'
import { checkNtfyConnectivity } from '../services/ntfy'
import { getLLMClient } from '../services/llm/factory'
import { checkDockerhubStatus } from '../services/dockerhubStatus'
import { getPortainerStatus } from '../services/portainerStatus'
import type { ServiceStatus } from '../../shared/types'

export const healthRouter = Router()

healthRouter.get('/health', (_req: Request, res: Response) => {
  res.json({ status: 'ok' })
})

healthRouter.get('/api/health/status', requireAuth(['operator']), asyncRoute(async (_req, res) => {
  const [ntfy, dockerhub] = await Promise.all([
    checkNtfyConnectivity(),
    checkDockerhubStatus(),
  ])

  const llmClient = getLLMClient()
  const llm: ServiceStatus = llmClient ? await llmClient.checkConnectivity() : 'not_configured'

  res.json({
    portainer: readPortainerStatus(),
    ntfy,
    llm,
    airflow: 'not_configured',
    dockerhub,
  })
}))

// Même état que le bandeau, lu dans le cache (services/portainerStatus.ts) : aucun appel vers
// Portainer, la vérification périodique l'alimente. Une version trop ancienne reste « connected » :
// la connexion fonctionne, le refus du hissage est signalé par le bandeau de version.
function readPortainerStatus(): ServiceStatus {
  const { status } = getPortainerStatus()
  return status === 'ok' || status === 'too_old' ? 'connected' : 'error'
}
