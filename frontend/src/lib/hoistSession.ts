// Suivi d'un hissage gardé le temps de l'onglet (conception B, §3.6) : après un rechargement de la page, la carte
// reprend le sondage du job et la fin de son attente. sessionStorage peut être absent ou lever (navigation privée,
// stockage bloqué ou plein) : chaque accès est protégé, et un stockage indisponible ne fait que perdre la reprise.
// Une valeur illisible ou d'une autre forme est ignorée et retirée.

export interface HoistSession {
  jobId: string
  // Fin de l'attente du frontend (millisecondes, horloge du navigateur) : clic + waitSeconds.
  stopWaitingAt: number
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function storageKey(environmentId: number, stackId: number): string {
  return `shipkeeper:hoist:${environmentId.toString()}:${stackId.toString()}`
}

// Trace en console d'un stockage indisponible (pas de Pino côté navigateur) : l'opération et le nom de l'erreur
// (QuotaExceededError, SecurityError...), jamais son message (le navigateur peut y citer la clé ou la valeur), ni la
// clé, ni le jobId, ni la valeur stockée.
function warnStorageUnavailable(operation: 'read' | 'write' | 'clear', err: unknown): void {
  // DOMException n'hérite pas toujours d'Error (jsdom, anciens navigateurs) : seul son champ name est lu.
  const name = typeof err === 'object' && err !== null && 'name' in err ? err.name : undefined
  const errorName = typeof name === 'string' ? name : typeof err
  // eslint-disable-next-line no-console -- frontend : console.warn est la seule trace possible, sans donnée sensible
  console.warn(`[ShipKeeper] Hoist tracking storage unavailable (${operation}, ${errorName}): resume after reload is lost`)
}

function parseSession(raw: string): HoistSession | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null || !('jobId' in parsed) || !('stopWaitingAt' in parsed)) return null
  const { jobId, stopWaitingAt } = parsed
  if (typeof jobId !== 'string' || !UUID_PATTERN.test(jobId)) return null
  if (typeof stopWaitingAt !== 'number' || !Number.isFinite(stopWaitingAt)) return null
  return { jobId, stopWaitingAt }
}

export function readHoistSession(environmentId: number, stackId: number): HoistSession | null {
  try {
    const raw = window.sessionStorage.getItem(storageKey(environmentId, stackId))
    if (raw === null) return null
    const session = parseSession(raw)
    if (session === null) window.sessionStorage.removeItem(storageKey(environmentId, stackId))
    return session
  } catch (err) {
    // Stockage indisponible : pas de reprise, la carte démarre au repos.
    warnStorageUnavailable('read', err)
    return null
  }
}

export function writeHoistSession(environmentId: number, stackId: number, session: HoistSession): void {
  try {
    window.sessionStorage.setItem(storageKey(environmentId, stackId), JSON.stringify(session))
  } catch (err) {
    // Stockage indisponible ou plein : le suivi continue, seule la reprise après rechargement est perdue.
    warnStorageUnavailable('write', err)
  }
}

export function clearHoistSession(environmentId: number, stackId: number): void {
  try {
    window.sessionStorage.removeItem(storageKey(environmentId, stackId))
  } catch (err) {
    // Stockage indisponible : rien n'a pu y être écrit.
    warnStorageUnavailable('clear', err)
  }
}
