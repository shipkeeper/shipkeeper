// Statuts d'un job de hissage (conception B, §3.2 ; migration 0024)
export type DeployStatus =
  | 'queued'       // job créé, en attente de créneau
  | 'running'      // lectures préalables puis PUT
  | 'deploying'    // PUT envoyé, Portainer déploie
  | 'verifying'    // Portainer a réussi, conteneurs mis à jour en attente de preuve
  | 'success'      // hissage prouvé
  | 'error'        // échec signalé (refus avant le PUT, E024, E025, E028)
  | 'unknown'      // résultat impossible à prouver (E009, E027)
  | 'interrupted'  // job orphelin marqué au redémarrage

// Code du résultat d'un hissage (docs/errors.md), null pour un succès ou un refus d'avant B.
// Codes du résultat d'un job exposés par l'API (filtre du catalogue) : refus avant le PUT (E018 à E021) et
// résultats du suivi (E009, E024, E025, E027, E028). Tout autre code reste dans error_message.
export const DEPLOY_RESULT_CODES = ['E009', 'E018', 'E019', 'E020', 'E021', 'E024', 'E025', 'E027', 'E028'] as const
export type DeployResultCode = typeof DEPLOY_RESULT_CODES[number]

// Réponse du POST de hissage (200), et du refus DEPLOY_IN_PROGRESS (409, job déjà en cours) : waitSeconds est la
// durée d'attente du frontend après le clic (DEPLOY_TIMEOUT_SECONDS, conception B §3.6), au-delà de laquelle il
// relit le statut et cesse d'attendre.
export interface RedeployAcceptedResponse {
  jobId: string
  waitSeconds: number
}

export interface DeployInProgressResponse {
  error: 'DEPLOY_IN_PROGRESS'
  jobId: string
  waitSeconds: number
}

// User roles
export type Role = 'admin' | 'operator' | 'viewer'

// Stack status (for UI display)
// Priority when aggregating multiple services/images into one badge:
// error > anchor-lost > local-unresolved > anchor-check > update-available > up-to-date >
// pending-scan > untracked
export type StackStatus =
  | 'up-to-date'
  | 'update-available'
  | 'error'
  | 'untracked'
  | 'anchor-check'
  | 'anchor-lost'
  // Distinct from the DB CHECK's unrelated 'unresolved' value (resolution_status,
  // owned by scanner.ts's dangling-image fallback) - deliberately not named 'unresolved'
  // to avoid colliding with that unrelated concept.
  | 'local-unresolved'
  // D2/D4-eligible image (no ImageManifestDescriptor, origin resolvable), but
  // scanner.ts has never touched its image_digest_cache row yet - resolves itself at
  // the next scan, no retry mechanism involved (distinct from 'local-unresolved').
  | 'pending-scan'

// Scan trigger types
export type ScanTrigger = 'cron' | 'manual' | 'airflow'

// External service connection status
export type ServiceStatus = 'connected' | 'error' | 'not_configured'

// --- API Response types ---

export interface HealthResponse {
  status: 'ok'
}

export interface HealthStatusResponse {
  portainer: ServiceStatus
  ntfy: ServiceStatus
  llm: ServiceStatus
  airflow: ServiceStatus
  dockerhub: ServiceStatus
}

// État Portainer mis en cache par le backend (services/portainerStatus.ts) - seule source du
// bandeau de mode dégradé et du refus du hissage.
export type PortainerState = 'ok' | 'unreachable' | 'auth_failed' | 'too_old'

export interface PortainerSupportLine {
  // Ligne de version « majeure.mineure ».
  line: string
  // Fin de support et de maintenance, au mois près comme la source (AAAA-MM) : la ligne est
  // maintenue jusqu'au dernier jour de ce mois inclus.
  endOfSupport: string
}

// GET /api/portainer/status (et POST …/recheck) - servi depuis le cache, aucun appel vers Portainer
// pour le GET. version : dernière version détectée, null tant qu'aucune vérification n'a pu la
// lire (compatible et maintained sont alors null aussi).
export interface PortainerStatusResponse {
  status: PortainerState
  checkedAt: string | null
  version: string | null
  compatible: boolean | null
  maintained: boolean | null
  minimumRequired: string
  maintainedLines: PortainerSupportLine[]
}

// 409 de POST /api/stacks/:id/redeploy quand l'état Portainer n'est pas « ok ».
export interface HoistBlockedResponse {
  error: 'HOIST_BLOCKED'
  code: 'E001' | 'E002' | 'E003'
  portainerStatus: Exclude<PortainerState, 'ok'>
}

// 409 de POST /api/stacks/:id/redeploy quand le nom relu dans Portainer figure dans EXCLUDED_STACKS.
export interface StackExcludedResponse {
  error: 'STACK_EXCLUDED'
  code: 'E020'
}

// 409 de POST /api/stacks/:id/redeploy quand le compose relu dans Portainer contient un service
// construit localement dont le pull échouerait (backend/services/localBuild.ts).
export interface LocalBuildResponse {
  error: 'LOCAL_BUILD'
  code: 'E021'
}

// 409 de POST /api/stacks/:id/redeploy quand la vue serveur de la stack (celle de GET /api/stacks, recalculée à la
// requête) n'a aucune mise à jour à appliquer (isHoistable, backend/services/stackView.ts). Aucun job créé.
export interface NothingToHoistResponse {
  error: 'NOTHING_TO_HOIST'
  code: 'E029'
}

// 502 de POST /api/stacks/:id/redeploy quand la stack ne peut pas être relue dans Portainer.
export interface StackReadFailedResponse {
  error: 'STACK_READ_FAILED'
  code: 'E018'
}

// GET /api/stacks : liste des conteneurs ou des stacks de l'environnement illisible dans Portainer -
// une erreur explicite, jamais une liste vide qui passerait pour « aucune stack ».
export interface StacksReadFailedResponse {
  error: 'STACKS_READ_FAILED'
  code: 'E022'
}

export interface DeployJobStatusResponse {
  status: DeployStatus
  // Code E0xx du résultat, filtré sur DEPLOY_RESULT_CODES (jamais error_message) ; null en cours, pour un succès,
  // ou un refus sans code exposé.
  code: DeployResultCode | null
  updatedAt: string
  // Échéance réelle du job : fin de la phase en cours (PUT et deploying : 16 ou 20 min après l'envoi, §3.2),
  // plus DEPLOY_TIMEOUT_SECONDS de vérification. Au-delà, le frontend arrête d'attendre (suivi perdu).
  deadlineAt: string
}

// --- Portainer types ---

export interface PortainerEnvironment {
  id: number
  name: string
  status: number // 1 = online, 2 = offline
  url: string
  stackCount: number
}

// --- Stack types ---

export interface ImageInfo {
  name: string
  // Normalized image_digest_cache key (`repository:tag`) - required by POST /api/images/recheck,
  // distinct from `name` (the raw, unnormalized image reference as reported by Docker).
  cacheKey: string
  currentTag: string
  localDigest: string | null
  remoteDigest: string | null
  hasUpdate: boolean
  semverLatest: string | null
  llmSummary: string | null
  isUntracked: boolean
  rateLimitedUntil: string | null
  cacheStale: boolean
  // The last registry answer for this image is a definitive refusal ('registry'), or a transient
  // failure ('failed', 'rate-limited') without a last known digest - shown "Erreur" whatever the
  // comparison path. A transient failure with a last known digest is not (isErrorShown, stackView.ts).
  hasError: boolean
  // cacheStale stuck true past the configured retry limit - background re-verification
  // gave up; the cached values may be stale until a manual recheck or new deploy/scan.
  staleRetryExhausted: boolean
  // Origin resolvable, but neither ImageManifestDescriptor nor remote_config_digest is
  // cached yet to compare against - not a failure, nothing to compare for now (D4).
  localDigestUnresolved: boolean
  // D2/D4-eligible, but scanner.ts has never touched this image's cache row at all -
  // distinct from localDigestUnresolved (scanner ran, genuinely couldn't compare).
  pendingFirstScan: boolean
  // Cause of the last failed registry answer, shown with the status: next to "Erreur", or as a
  // secondary note when hasError is false (transient failure with a last known digest).
  fetchError: FetchFailure | null
  // Time of the last valid registry answer (remote_checked_at) - dates the last known digest
  // still compared during a transient failure. null when none is known.
  lastValidDataAt: string | null
  // Why no registry tracks this image, shown under "Non surveillée" - not an error.
  untrackedReason: UntrackedReason | null
  // Registre qui a réellement vérifié l'image quand ce n'est pas celui de son nom (resolved_registry) :
  // 'dockerhub' pour un relais Docker Hub (docker.n8n.io/…), « Vérifié via Docker Hub ». null sinon.
  verifiedVia: 'dockerhub' | null
}

// 'failed' : réseau, 5xx ou anomalie, revérifié par staleRecheck (délai croissant) et au sondage
// suivant. 'rate-limited' : 429, revérifié dès que rateLimitedUntil est passé. 'registry' : refus
// déterministe du registre (identifiants rejetés, challenge malformé). 'redirect-refused' : refus
// déterministe aussi - le registre a répondu par une redirection, jamais suivie (E023).
export type FetchFailure = 'failed' | 'rate-limited' | 'registry' | 'redirect-refused'

// Pourquoi aucun registre ne suit l'image. Verdicts resolution_status : 'absent' - dépôt ou tag
// inexistant, ou privé sans identifiants valides (« Absente du registre ou image privée ») ;
// 'local' - construite localement, RepoDigests vide (« Image construite localement »). Et
// 'unmanaged' - stack hors Portainer, jamais comparée (« Stack hors Portainer »). 'digest-pinned' - référence
// déclarée épinglée par digest (depot@sha256, depot:tag@sha256) : jamais comparée au registre, jamais hissable
// (« Épinglée par digest »).
export type UntrackedReason = 'absent' | 'local' | 'unmanaged' | 'digest-pinned'

export interface Stack {
  id: number | null  // null si stack non gérée par Portainer
  name: string
  environmentId: number
  environmentName: string
  status: StackStatus
  images: ImageInfo[]
  isShipKeeper: boolean
  isExcluded: boolean
  isManaged: boolean
  gitManaged: boolean  // stack déployée depuis Git : hissage refusé (E019). Jamais le contenu de GitConfig.
  hoistable: boolean  // réellement hissable depuis ShipKeeper (isHoistable, backend/services/stackView.ts)
  // Blocage structurel du hissage, qu'il y ait une mise à jour ou non (hoistBlockerFor,
  // backend/services/stackView.ts). null : rien ne bloque. Motif affiché par HISSER.
  hoistBlocker: HoistBlocker | null
  checkedAt: string | null
}

// Ce qui empêche structurellement HISSER d'aboutir. Les statuts d'affichage (error, anchor-lost,
// local-unresolved, anchor-check, untracked) n'en font pas partie : ils décrivent une image, pas
// ce que le redéploiement de la stack ferait.
export type HoistBlocker =
  | 'unmanaged'    // stack absente de Portainer (conteneurs lancés hors stack) : rien à redéployer
  | 'excluded'     // EXCLUDED_STACKS (E020)
  | 'git-managed'  // déployée depuis Git (E019)
  | 'deploying'    // un hissage de cette stack est déjà en cours ou en vérification
  | 'local-build'  // un service construit localement ferait échouer le pull du hissage (E021)

// --- User types ---

export interface User {
  id: string
  username: string
  role: Role
  createdAt: string
  updatedAt: string
}

export interface UserSession {
  id: string
  userId: string
  createdAt: string
  expiresAt: string
  revokedAt: string | null
}

// --- Auth types ---

export interface LoginRequest {
  username: string
  password: string
}

export interface LoginResponse {
  accessToken: string
  user: User
}

// --- Settings types ---

export interface NtfySettings {
  enabled: boolean
}

export interface Settings {
  cron: string
  logRetention: number
  staleRetryMaxAttempts: number
  notifications: {
    ntfy: NtfySettings
  }
}

// --- Log types ---

export interface LogEntry {
  id: number | string
  type: 'scan' | 'deploy'
  environment: string
  status: string
  started_at: string
  finished_at: string | null
  actor: string | null
  details?: Record<string, unknown>
}

// --- Admin session types ---

export interface AdminSession {
  id: string
  userId: string
  username: string
  createdAt: string
  expiresAt: string
}

// --- Scan types ---

export interface ScanResult {
  startedAt: string
  finishedAt: string
  environment: string
  stacksTotal: number
  updatesFound: number
  errors: number
  envsOffline: number
  triggeredBy: ScanTrigger
  nextScan: string | null
}
