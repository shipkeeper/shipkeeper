import { logger } from '../logger'
import { errorRef } from '../errors/catalog'
import { checkPortainer, type PortainerCheckResult } from './portainer'
import {
  PORTAINER_MIN_COMPATIBLE_VERSION,
  getMaintainedLines,
  isPortainerVersionCompatible,
  isPortainerVersionMaintained,
} from './portainerCompatibility'
import type { HoistBlockedResponse, PortainerState, PortainerStatusResponse } from '../../shared/types'

// Revérification périodique : un Portainer revenu en ligne, une clé corrigée ou une mise à jour
// de Portainer sont pris en compte sans redémarrer le conteneur ShipKeeper.
export const PORTAINER_CHECK_INTERVAL_MS = 60_000

// Âge minimal du dernier résultat avant qu'une revérification à la demande (bouton
// « Réessayer ») reparte vers Portainer : en deçà, le résultat en cache est renvoyé. Des clics répétés ou plusieurs onglets ne provoquent donc jamais de rafale
// d'appels sortants, quel que soit le rôle de l'utilisateur.
export const PORTAINER_RECHECK_MIN_INTERVAL_MS = 15_000

export interface PortainerStatusSnapshot {
  status: PortainerState
  // Dernière version détectée, conservée quand Portainer devient injoignable.
  version: string | null
  // null avant la première vérification, qui se termine avant app.listen() : l'état initial
  // n'est donc jamais servi, et il refuse le hissage si le code le lisait malgré tout.
  checkedAt: string | null
}

// Seule source de vérité de l'état Portainer : le bandeau du frontend, le refus du hissage et
// GET /api/health/status la lisent, aucune route ne déduit son propre signal.
let snapshot: PortainerStatusSnapshot = { status: 'unreachable', version: null, checkedAt: null }
let inFlight: Promise<PortainerStatusSnapshot> | null = null
let monitor: NodeJS.Timeout | null = null

export function getPortainerStatus(): PortainerStatusSnapshot {
  return snapshot
}

// Réponse de GET /api/portainer/status - calculée depuis le cache et la liste de fin de support
// livrée avec le code : aucun appel sortant.
export function getPortainerStatusResponse(): PortainerStatusResponse {
  const { status, version, checkedAt } = snapshot
  return {
    status,
    checkedAt,
    version,
    compatible: version === null ? null : isPortainerVersionCompatible(version),
    maintained: version === null ? null : isPortainerVersionMaintained(version),
    minimumRequired: PORTAINER_MIN_COMPATIBLE_VERSION,
    maintainedLines: getMaintainedLines(),
  }
}

// Ne lève jamais. Une vérification déjà en cours est partagée, un résultat de moins de
// PORTAINER_RECHECK_MIN_INTERVAL_MS est renvoyé tel quel.
export function refreshPortainerStatus(): Promise<PortainerStatusSnapshot> {
  if (inFlight) return inFlight
  if (snapshot.checkedAt !== null && Date.now() - Date.parse(snapshot.checkedAt) < PORTAINER_RECHECK_MIN_INTERVAL_MS) {
    return Promise.resolve(snapshot)
  }
  inFlight = runCheck().finally(() => {
    inFlight = null
  })
  return inFlight
}

export function startPortainerStatusMonitor(): void {
  if (monitor) return
  monitor = setInterval(() => {
    void refreshPortainerStatus()
  }, PORTAINER_CHECK_INTERVAL_MS)
  // N'empêche pas le processus de s'arrêter (tests, arrêt propre du conteneur).
  monitor.unref()
}

export function stopPortainerStatusMonitor(): void {
  if (monitor) clearInterval(monitor)
  monitor = null
}

const BLOCKING_CODES: Record<HoistBlockedResponse['portainerStatus'], HoistBlockedResponse['code']> = {
  unreachable: 'E001',
  auth_failed: 'E002',
  too_old: 'E003',
}

// Hissage refusé tant que l'état n'est pas « ok » : aucune écriture ne part vers Portainer.
// Les sondages (lectures) restent permis.
export function getHoistBlocker(): Pick<HoistBlockedResponse, 'portainerStatus' | 'code'> | null {
  const { status } = snapshot
  return status === 'ok' ? null : { portainerStatus: status, code: BLOCKING_CODES[status] }
}

async function runCheck(): Promise<PortainerStatusSnapshot> {
  let result: PortainerCheckResult
  try {
    result = await checkPortainer()
  } catch {
    // checkPortainer ne lève pas - filet pour ne jamais laisser une promesse rejetée ici.
    result = { status: 'unreachable', version: null, detail: 'unexpected error during Portainer check' }
  }

  const previous = snapshot
  const { version } = result
  snapshot = {
    status: result.status,
    version: version ?? previous.version,
    checkedAt: new Date().toISOString(),
  }
  const versionChanged = version !== null && version !== previous.version
  // La première vérification est toujours journalisée, même si elle confirme l'état initial.
  const isFirstCheck = previous.checkedAt === null
  if (isFirstCheck || result.status !== previous.status) logTransition(isFirstCheck, result)
  // Mise à jour (ou retour en arrière) de Portainer sans changement d'état : toujours trop ancien.
  else if (versionChanged && result.status === 'too_old') logTooOld(result.version)
  if (versionChanged && !isPortainerVersionMaintained(version)) {
    logger.warn(
      { version, maintainedLines: getMaintainedLines().map(l => l.line) },
      `Portainer ${version} is no longer maintained by Portainer - upgrade to a maintained version (hoisting stays enabled)`
    )
  }
  return snapshot
}

function logTooOld(version: string): void {
  logger.error(
    { version, minimumRequired: PORTAINER_MIN_COMPATIBLE_VERSION },
    `Portainer version ${version} not supported - requires >= ${PORTAINER_MIN_COMPATIBLE_VERSION}, hoisting disabled ${errorRef('E003')}`
  )
}

// Une seule ligne de log par changement d'état, jamais à chaque vérification.
function logTransition(isFirstCheck: boolean, result: PortainerCheckResult): void {
  switch (result.status) {
    case 'unreachable':
      logger.error(
        { detail: result.detail },
        `Portainer is unreachable - degraded mode, hoisting disabled until it is reachable again ${errorRef('E001')}`
      )
      return
    case 'auth_failed':
      logger.error(`Portainer authentication failed (${result.httpStatus.toString()}) - check your credentials ${errorRef('E002')}`)
      return
    case 'too_old':
      logTooOld(result.version)
      return
    case 'ok':
      logger.info(
        { version: result.version },
        isFirstCheck ? 'Portainer version check passed' : 'Portainer is available again - leaving degraded mode'
      )
  }
}
