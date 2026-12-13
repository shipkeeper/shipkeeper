import { Router } from 'express'
import { z } from 'zod'
import { validate, validateParams } from '../middleware/validate'
import { requireAuth } from '../middleware/auth'
import { asyncRoute } from '../utils/asyncHandler'
import { enqueueRedeploy, getJobStatus } from '../services/deployQueue'
import { getHoistBlocker } from '../services/portainerStatus'
import { getStackIdentity, type StackIdentity } from '../services/portainer'
import { isExcludedStack } from '../lib/stackExclusion'
import { assertNoLocalBuild, LocalBuildError } from '../services/localBuild'
import { readStackView } from '../services/stackView'
import type { Stack } from '../../shared/types'
import { logger } from '../logger'
import { jobIdParamSchema, numericIdParamSchema } from '../schemas/params.schema'
import { env } from '../config/env'
import type { DeployInProgressResponse, HoistBlockedResponse, LocalBuildResponse, NothingToHoistResponse, RedeployAcceptedResponse, StackExcludedResponse, StackReadFailedResponse } from '../../shared/types'

export const jobsRouter = Router()

// Corps vide et strict : le nom et l'environnement viennent de la stack relue dans Portainer, et
// un champ envoyé par le client est refusé plutôt qu'ignoré en silence.
const redeployBodySchema = z.object({}).strict()

// Hissage sans objet : le prédicat « hissable » (isHoistable, porté par la vue) est faux, sauf pour un blocage qui a sa
// propre réponse, rendue plus loin :
//  - job en vol (deploying) : 409 DEPLOY_IN_PROGRESS avec son jobId, que l'interface suit, même si la vue n'a plus de
//    mise à jour (conteneur déjà recréé pendant la vérification) ;
//  - stack Git avec une mise à jour : job refusé en E019, inchangé.
// Exclue (E020) et construite localement (E021) sont refusées plus haut ; une stack non gérée n'a pas d'identifiant.
// Vue absente : aucun conteneur relevé pour cette stack, rien à mettre à jour.
function isNothingToHoist(view: Stack | null): boolean {
  if (view === null) return true
  if (view.hoistable || view.hoistBlocker === 'deploying') return false
  return !(view.hoistBlocker === 'git-managed' && view.images.some(img => img.hasUpdate))
}

jobsRouter.post(
  '/stacks/:id/redeploy',
  requireAuth(['operator']),
  validateParams(numericIdParamSchema),
  validate(redeployBodySchema),
  asyncRoute(async (req, res) => {
    const stackId = parseInt(req.params['id'] ?? '', 10)
    if (isNaN(stackId)) {
      res.status(400).json({ error: 'Invalid stack id' })
      return
    }

    // Portainer injoignable (E001), clé refusée (E002) ou version trop ancienne (E003) : refus
    // avant toute création de job, donc aucun appel vers Portainer.
    const blocker = getHoistBlocker()
    if (blocker) {
      res.status(409).json({ error: 'HOIST_BLOCKED', ...blocker } satisfies HoistBlockedResponse)
      return
    }

    // Identité de la stack lue dans Portainer : le contrôle d'exclusion, l'historique, les logs, les
    // notifications, le PUT et la vérification post-déploiement portent sur ce nom et cet environnement.
    let stack: StackIdentity
    try {
      stack = await getStackIdentity(stackId)
    } catch (err) {
      logger.warn({ stackId, err: (err as Error).message }, 'Hoist refused: stack identity could not be read from Portainer')
      res.status(502).json({ error: 'STACK_READ_FAILED', code: 'E018' } satisfies StackReadFailedResponse)
      return
    }

    if (isExcludedStack(stack.name)) {
      res.status(409).json({ error: 'STACK_EXCLUDED', code: 'E020' } satisfies StackExcludedResponse)
      return
    }

    // Image construite localement (E021) : décidé sur le compose relu dans Portainer, avant toute
    // création de job. Compose illisible → même refus que l'identité illisible (E018).
    try {
      await assertNoLocalBuild(stackId, stack.environmentId)
    } catch (err) {
      if (err instanceof LocalBuildError) {
        logger.warn({ stackId, service: err.service }, 'Hoist refused: locally built image would fail to pull')
        res.status(409).json({ error: 'LOCAL_BUILD', code: 'E021' } satisfies LocalBuildResponse)
        return
      }
      logger.warn({ stackId, err: (err as Error).message }, 'Hoist refused: compose file could not be read from Portainer')
      res.status(502).json({ error: 'STACK_READ_FAILED', code: 'E018' } satisfies StackReadFailedResponse)
      return
    }

    // Prédicat « hissable » calculé ici, sur la vue de GET /api/stacks recalculée pour cette stack : un état affiché
    // périmé (onglet resté ouvert, cache d'une heure) ne crée ni job ni PUT. Après un E024, les anciens conteneurs
    // tournent encore et la mise à jour reste proposée : un nouvel essai part.
    let view: Stack | null
    try {
      view = await readStackView(stackId, stack.environmentId)
    } catch (err) {
      logger.warn({ stackId, err: (err as Error).message }, 'Hoist refused: stack view could not be read from Portainer')
      res.status(502).json({ error: 'STACK_READ_FAILED', code: 'E018' } satisfies StackReadFailedResponse)
      return
    }
    if (isNothingToHoist(view)) {
      logger.warn({ stackId, hoistBlocker: view?.hoistBlocker ?? null }, 'Hoist refused: no update to apply')
      res.status(409).json({ error: 'NOTHING_TO_HOIST', code: 'E029' } satisfies NothingToHoistResponse)
      return
    }

    const result = await enqueueRedeploy(stackId, stack.name, stack.environmentId, req.user!.username)

    // Attente du frontend après le clic (§3.6) : au-delà, il relit le statut et cesse d'attendre.
    const waitSeconds = env.DEPLOY_TIMEOUT_SECONDS
    if (result.alreadyExists) {
      res.status(409).json({ error: 'DEPLOY_IN_PROGRESS', jobId: result.jobId, waitSeconds } satisfies DeployInProgressResponse)
      return
    }

    res.json({ jobId: result.jobId, waitSeconds } satisfies RedeployAcceptedResponse)
  })
)

jobsRouter.get(
  '/jobs/:jobId/status',
  validateParams(jobIdParamSchema),
  asyncRoute(async (req, res) => {
    const jobId = req.params['jobId'] ?? ''
    const status = await getJobStatus(jobId)

    if (!status) {
      res.status(404).json({ error: 'Job not found' })
      return
    }

    res.json(status)
  })
)
