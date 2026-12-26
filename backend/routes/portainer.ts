import { Router } from 'express'
import type { Request, Response } from 'express'
import { asyncRoute } from '../utils/asyncHandler'
import { requireAuth } from '../middleware/auth'
import { getPortainerStatusResponse, refreshPortainerStatus } from '../services/portainerStatus'

export const portainerRouter = Router()

// Tous rôles authentifiés, Viewers compris. Servi depuis le cache alimenté par la vérification
// de démarrage et la vérification périodique : aucune requête ne déclenche d'appel sortant.
// Volontairement absent de /api/config/public (non authentifié).
portainerRouter.get('/portainer/status', (_req: Request, res: Response) => {
  res.json(getPortainerStatusResponse())
})

// Bouton « Réessayer » (Operator et Admin, masqué pour un Viewer) : revérification immédiate, sauf si le dernier
// résultat date de moins de PORTAINER_RECHECK_MIN_INTERVAL_MS - il est alors renvoyé sans appel sortant. Un Viewer
// lit l'état (GET ci-dessus), il ne déclenche pas d'appel vers Portainer.
portainerRouter.post('/portainer/status/recheck', requireAuth(['operator']), asyncRoute(async (_req, res) => {
  await refreshPortainerStatus()
  res.json(getPortainerStatusResponse())
}))
