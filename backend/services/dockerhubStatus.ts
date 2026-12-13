import { env, isDockerhubConfigured } from '../config/env'
import { logger } from '../logger'
import { describeError } from '../lib/describeError'
import { TtlCache } from '../lib/ttlCache'
import type { ServiceStatus } from '../../shared/types'

// Demande de token pull sur une image publique : valide les identifiants sans lire de
// manifest, donc sans consommer de pull du quota (un pull = GET de manifest,
// https://docs.docker.com/docker-hub/usage/pulls/). 200 → identifiants acceptés, 401 →
// refusés (https://distribution.github.io/distribution/spec/auth/token/).
// URL figée : les identifiants ne partent que vers l'hôte d'auth Docker, jamais vers un
// hôte dérivé d'une réponse (redirect: 'error').
const DOCKERHUB_TOKEN_URL =
  'https://auth.docker.io/token?service=registry.docker.io&scope=repository:library/alpine:pull'
const DOCKERHUB_STATUS_TIMEOUT_MS = 5_000
// La page Paramètres rafraîchit les statuts toutes les 30 s : sans cache, chaque onglet
// ouvert solliciterait Docker Hub à ce rythme.
const DOCKERHUB_STATUS_CACHE_TTL_MS = 5 * 60_000

const statusCache = new TtlCache<'dockerhub', ServiceStatus>(DOCKERHUB_STATUS_CACHE_TTL_MS)

async function probeCredentials(username: string, token: string): Promise<ServiceStatus> {
  const encoded = Buffer.from(`${username}:${token}`).toString('base64')
  try {
    const response = await fetch(DOCKERHUB_TOKEN_URL, {
      headers: { Authorization: `Basic ${encoded}` },
      redirect: 'error',
      signal: AbortSignal.timeout(DOCKERHUB_STATUS_TIMEOUT_MS),
    })
    if (response.ok) return 'connected'
    logger.warn({ status: response.status }, 'Docker Hub credentials check rejected')
    return 'error'
  } catch (err) {
    logger.warn({ err: (err as Error).message, cause: describeError(err) }, 'Docker Hub credentials check failed')
    return 'error'
  }
}

export async function checkDockerhubStatus(): Promise<ServiceStatus> {
  if (!isDockerhubConfigured(env)) return 'not_configured'

  const cached = statusCache.get('dockerhub')
  if (cached !== undefined) return cached

  const status = await probeCredentials(env.DOCKERHUB_USERNAME, env.DOCKERHUB_TOKEN)
  statusCache.set('dockerhub', status)
  return status
}

export function resetDockerhubStatusCache(): void {
  statusCache.reset()
}
