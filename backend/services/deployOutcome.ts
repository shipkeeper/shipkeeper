import semver from 'semver'

// Règles de décision du suivi d'un hissage (conception B, docs/dev/design-b-deploy-tracking.md §3.1 à §3.4).
// Module pur : ni base, ni réseau, ni horloge implicite. L'heure de ShipKeeper (nowMs, millisecondes) est passée
// en paramètre et ne sert qu'aux échéances ; elle n'est jamais comparée à une date de Portainer (UpdateDate,
// DeploymentStatus[].Time, secondes Unix de l'horloge de Portainer), qui n'est comparée qu'à une autre date de
// Portainer. Un succès exige deux preuves positives (§3.1) : Portainer a réussi, puis chaque conteneur dont
// l'image change tourne sur la nouvelle image. Un échec exige un signal positif. Sinon, à l'échéance : unknown.

export type DeployState = 'deploying' | 'verifying' | 'success' | 'error' | 'unknown'
export type DeployResultCode = 'E009' | 'E024' | 'E025' | 'E027' | 'E028'

// Raison de la décision, pour les journaux (§3.7 : passage en repli avec sa raison).
export type DecisionReason =
  | 'put-conflict'
  | 'portainer-failed'
  | 'portainer-status-error'
  | 'unattributed-status-error'
  | 'other-deployment'
  | 'portainer-sync-ok'
  | 'portainer-status-active'
  | 'update-date-changed'
  | 'containers-recreated'
  | 'portainer-in-progress'
  | 'waiting'
  | 'deploying-deadline'
  | 'updated-container-stopped'
  | 'updated-container-restarting'
  | 'no-update-expected'
  | 'containers-confirmed'
  | 'verifying-deadline'
  | 'empty-snapshot'
  // Panne du suivi après l'envoi du PUT, refus avant l'envoi (deployQueue) : jamais rendues par les règles de ce module.
  | 'tracking-failed'
  | 'refused-before-put'
  | 'interrupted-before-put'

export interface Decision {
  state: DeployState
  code: DeployResultCode | null
  reason: DecisionReason
}

// Issue du PUT, d'après sa réponse (§3.3).
export type PutOutcome =
  // 200 d'un Portainer synchrone (≤ 2.40) : le déploiement est terminé et réussi.
  | { kind: 'sync-ok' }
  // 200 d'un Portainer asynchrone (≥ 2.41, Status 3) ; t0 = DeploymentStatus[0].Time, null s'il manque.
  | { kind: 'async-accepted'; t0: number | null }
  // 409 : un déploiement de la stack est déjà en cours dans Portainer ; rien n'a été déployé par ShipKeeper.
  | { kind: 'conflict' }
  // Erreur HTTP venue de Portainer (500 d'un déploiement synchrone en échec, autre 4xx/5xx).
  | { kind: 'portainer-failed' }
  // Délai, coupure, erreur HTTP d'un intermédiaire (502/503/504, 52x de Cloudflare, page HTML, corps vide),
  // réponse illisible : le PUT a pu être traité.
  | { kind: 'unknown' }

// Ce que l'appelant a obtenu du PUT (redeployStack et ses erreurs), avant classement.
export type PutResult =
  // 2xx ; response : statut lu dans le corps, null si sa forme n'est pas celle attendue.
  | { kind: 'ok'; response: { status: number | null; deploymentStatus: DeploymentStatusEntry[] } | null }
  | { kind: 'conflict' }
  // fromPortainer : corps JSON au format d'erreur de Portainer. Sinon la réponse vient d'un intermédiaire
  // (proxy, Cloudflare) et ne dit rien du déploiement, quel que soit son code.
  | { kind: 'http-error'; status: number; fromPortainer: boolean }
  | { kind: 'no-response' }

export interface DeploymentStatusEntry {
  status: number
  time: number
}

// Relevé de GET /api/stacks/{id} (readStackDeployStatus).
export interface StackStatusReading {
  status: number | null
  deploymentStatus: DeploymentStatusEntry[]
  updateDate: number | null
}

// Instantané d'un service, relevé avant le PUT.
export interface ServiceSnapshot {
  containerName: string
  // Image à mettre à jour au moment du hissage (local ≠ remote) : seuls ces services comptent.
  expectsChange: boolean
  containerIdBefore: string
  imageIdBefore: string
  // ImageID attendu (remote_config_digest connu), null sinon. Comparé seulement si expectedManifestDigest est null.
  expectedImageId: string | null
  // remote_digest attendu quand le conteneur avait un ImageManifestDescriptor avant le PUT (famille du manifeste,
  // containerd image store), null sinon (famille de la config).
  expectedManifestDigest: string | null
}

// Un conteneur dans un relevé de containers/json?all=true.
export interface ContainerObservation {
  containerName: string
  containerId: string
  imageId: string
  // ImageManifestDescriptor.digest (manifeste de la plateforme), null si le démon ne le fournit pas.
  manifestDigest: string | null
  state: string
}

// Relevé lisible des conteneurs du projet, horodaté par l'horloge de ShipKeeper (écart entre relevés).
export interface ContainerReading {
  atMs: number
  containers: ContainerObservation[]
}

export interface DeployingInput {
  put: PutOutcome
  nowMs: number
  deadlineMs: number
  // UpdateDate relu juste avant le PUT ; null : preuve par UpdateDate désactivée pour le job.
  updateDateBefore: number | null
  // Dernier relevé lisible de la stack, null si aucun.
  stackStatus: StackStatusReading | null
  services: ServiceSnapshot[]
  // Dernier relevé lisible des conteneurs, null si aucun.
  containers: ContainerObservation[] | null
}

export interface VerifyingInput {
  nowMs: number
  deadlineMs: number
  services: ServiceSnapshot[]
  // Relevés lisibles des conteneurs depuis l'entrée en verifying, du plus ancien au plus récent.
  readings: ContainerReading[]
}

// Statuts de stack de Portainer (api/portainer.go) : 3 et 4 n'existent qu'à partir de 2.41.
const STACK_STATUS_ACTIVE = 1
const STACK_STATUS_INACTIVE = 2
const STACK_STATUS_DEPLOYING = 3
const STACK_STATUS_ERROR = 4

// Échéances de deploying (D3), comptées depuis put_sent_at.
export const DEPLOYING_SYNC_TIMEOUT_MS = 20 * 60 * 1000
export const DEPLOYING_ASYNC_TIMEOUT_MS = 16 * 60 * 1000
// Un conteneur mis à jour doit tourner sur deux relevés espacés d'au moins 10 s (D1).
export const RUNNING_CONFIRMATION_SPAN_MS = 10_000

export function classifyPut(result: PutResult): PutOutcome {
  switch (result.kind) {
    case 'conflict':
      return { kind: 'conflict' }
    case 'no-response':
      return { kind: 'unknown' }
    case 'http-error':
      return result.fromPortainer ? { kind: 'portainer-failed' } : { kind: 'unknown' }
    case 'ok': {
      const status = result.response?.status ?? null
      if (status === STACK_STATUS_DEPLOYING) {
        return { kind: 'async-accepted', t0: result.response?.deploymentStatus[0]?.time ?? null }
      }
      // Réponse illisible, Status absent ou inattendu (4 dans un 200) : le mode n'est pas établi.
      if (status === STACK_STATUS_ACTIVE || status === STACK_STATUS_INACTIVE) return { kind: 'sync-ok' }
      return { kind: 'unknown' }
    }
  }
}

// Mode du PUT attendu d'après la version détectée de Portainer (§3.3) : contrôle croisé, journalisé seulement,
// la branche suivie restant celle de la réponse du PUT. Asynchrone à partir de 2.41.0 ; null si la version
// n'est pas connue ou pas lisible.
export const PORTAINER_ASYNC_REDEPLOY_SINCE = '2.41.0'

export function expectedPortainerMode(version: string | null): 'sync' | 'async' | null {
  const parsed = version === null ? null : semver.coerce(version)
  if (parsed === null) return null
  return semver.gte(parsed, PORTAINER_ASYNC_REDEPLOY_SINCE) ? 'async' : 'sync'
}

// Mode constaté, tel qu'il est persisté (portainer_mode) : null quand le PUT a été refusé (409, échec Portainer),
// aucun déploiement n'ayant alors de mode.
export function observedPortainerMode(put: PutOutcome): 'sync' | 'async' | 'unknown' | null {
  switch (put.kind) {
    case 'sync-ok': return 'sync'
    case 'async-accepted': return 'async'
    case 'unknown': return 'unknown'
    case 'conflict':
    case 'portainer-failed':
      return null
  }
}

// Issue du PUT reprise après un redémarrage, d'après le mode persisté (portainer_mode, portainer_deploy_t0) : sync et
// async sont des réponses déjà reçues ; NULL (le PUT n'avait pas répondu, ou son refus 409/500 n'a pas été écrit)
// et unknown ne disent rien, le repli s'applique.
export function putOutcomeAfterRestart(mode: 'sync' | 'async' | 'unknown' | null, t0: number | null): PutOutcome {
  if (mode === 'sync') return { kind: 'sync-ok' }
  if (mode === 'async') return { kind: 'async-accepted', t0 }
  return { kind: 'unknown' }
}

export function deployingDeadlineMs(putSentAtMs: number, put: PutOutcome): number {
  return putSentAtMs + (put.kind === 'async-accepted' ? DEPLOYING_ASYNC_TIMEOUT_MS : DEPLOYING_SYNC_TIMEOUT_MS)
}

function findContainer(containers: ContainerObservation[], service: ServiceSnapshot): ContainerObservation | undefined {
  return containers.find(c => c.containerName === service.containerName)
}

// Recréé sur une nouvelle image : nouvel Id et nouvel ImageID.
function isRecreatedOnNewImage(service: ServiceSnapshot, container: ContainerObservation): boolean {
  return container.containerId !== service.containerIdBefore && container.imageId !== service.imageIdBefore
}

// Image du conteneur égale à l'attendue, dans la famille de l'instantané (jamais mélangées) :
//  - famille du manifeste (containerd image store) : ImageManifestDescriptor.digest égal au remote_digest. L'ImageID
//    n'y est jamais comparé : c'est le digest du manifeste ou, pour une image multi-architecture, de l'index. Un
//    descripteur absent après le PUT, présent avant, n'est pas une preuve ;
//  - famille de la config (overlay2) : ImageID égal au remote_config_digest quand il est connu.
function matchesExpectedImage(service: ServiceSnapshot, container: ContainerObservation): boolean {
  if (service.expectedManifestDigest !== null) return container.manifestDigest === service.expectedManifestDigest
  return service.expectedImageId === null || container.imageId === service.expectedImageId
}

// Mis à jour comme attendu : recréé sur une nouvelle image, égale à l'attendue quand elle est connue. Seule règle de
// confirmation, pour le suivi comme pour le résultat par service (deploy_job_services.outcome, deployQueue.ts).
export function isConfirmedUpdate(service: ServiceSnapshot, container: ContainerObservation): boolean {
  return isRecreatedOnNewImage(service, container) && matchesExpectedImage(service, container)
}

// §3.4.1 : UpdateDate changé depuis le relevé d'avant le PUT. Seulement sans DeploymentStatus (≤ 2.40, où
// UpdateDate n'est écrit qu'après un déploiement réussi) ; à partir de 2.41, il est écrit avant le déploiement.
function updateDateProvesSuccess(updateDateBefore: number | null, reading: StackStatusReading | null): boolean {
  if (updateDateBefore === null || reading === null || reading.updateDate === null) return false
  return reading.deploymentStatus.length === 0 && reading.updateDate !== updateDateBefore
}

// §3.4.2 : seuls les services expects_change doivent être recréés sur la nouvelle image ; aucun → les conteneurs
// ne prouvent rien. Tous les services de l'instantané doivent en plus avoir un conteneur présent et running
// (les autres peuvent garder leur Id) : un service resté created ou exited (port déjà pris) montre un up inachevé.
function containersProveUp(services: ServiceSnapshot[], containers: ContainerObservation[] | null): boolean {
  const expected = services.filter(s => s.expectsChange)
  if (containers === null || expected.length === 0) return false
  const allRunning = services.every(service => findContainer(containers, service)?.state === 'running')
  return allRunning && expected.every(service => {
    const container = findContainer(containers, service)
    return container !== undefined && isConfirmedUpdate(service, container)
  })
}

export function decideDeploying(input: DeployingInput): Decision {
  const { put, stackStatus } = input
  if (put.kind === 'conflict') return { state: 'error', code: 'E025', reason: 'put-conflict' }
  if (put.kind === 'portainer-failed') return { state: 'error', code: 'E024', reason: 'portainer-failed' }
  if (put.kind === 'sync-ok') return { state: 'verifying', code: null, reason: 'portainer-sync-ok' }

  // Asynchrone avec T0 : le statut de la stack est décisif pour notre déploiement, identifié par T0.
  if (put.kind === 'async-accepted' && put.t0 !== null && stackStatus !== null) {
    const latest = stackStatus.deploymentStatus[0]
    if (latest !== undefined && latest.time !== put.t0) {
      return { state: 'unknown', code: 'E027', reason: 'other-deployment' }
    }
    if (latest !== undefined) {
      if (stackStatus.status === STACK_STATUS_ACTIVE) return { state: 'verifying', code: null, reason: 'portainer-status-active' }
      if (stackStatus.status === STACK_STATUS_ERROR) return { state: 'error', code: 'E024', reason: 'portainer-status-error' }
    }
  }

  // Status 4 qu'on ne peut pas attribuer à notre déploiement (T0 inconnu ou absent du relevé, PUT sans réponse) :
  // ni échec prouvé ni succès possible à côté d'un échec signalé, et attendre ne le rendrait pas attribuable.
  if (stackStatus?.status === STACK_STATUS_ERROR) {
    return { state: 'unknown', code: 'E027', reason: 'unattributed-status-error' }
  }

  // Status 3 relu : un déploiement est en cours dans Portainer, le repli est suspendu quelle que soit l'issue du
  // PUT. Status 2 (inactive) ou absent n'est pas un signal : le repli s'applique.
  const portainerInProgress = stackStatus?.status === STACK_STATUS_DEPLOYING

  // Repli (§3.4). La preuve par UpdateDate est interdite après un PUT accepté en asynchrone : c'est un 2.41+, où
  // UpdateDate est écrit avant le déploiement.
  if (!portainerInProgress) {
    if (put.kind !== 'async-accepted' && updateDateProvesSuccess(input.updateDateBefore, stackStatus)) {
      return { state: 'verifying', code: null, reason: 'update-date-changed' }
    }
    if (containersProveUp(input.services, input.containers)) {
      return { state: 'verifying', code: null, reason: 'containers-recreated' }
    }
  }

  if (input.nowMs >= input.deadlineMs) return { state: 'unknown', code: 'E027', reason: 'deploying-deadline' }
  return { state: 'deploying', code: null, reason: portainerInProgress ? 'portainer-in-progress' : 'waiting' }
}

// Depuis combien de temps (ms) le conteneur du service tourne, mis à jour comme attendu et sous le même Id,
// sans interruption dans les relevés ; null s'il ne l'est pas dans le dernier relevé. L'image attendue est exigée
// sur chaque relevé de la fenêtre, pas seulement sur le dernier.
function confirmedRunningSpanMs(service: ServiceSnapshot, readings: ContainerReading[]): number | null {
  const latest = readings.at(-1)
  if (latest === undefined) return null
  const current = findContainer(latest.containers, service)
  if (current === undefined || current.state !== 'running' || !isConfirmedUpdate(service, current)) return null

  let earliestMs = latest.atMs
  for (let i = readings.length - 2; i >= 0; i--) {
    const reading = readings[i]
    const container = reading === undefined ? undefined : findContainer(reading.containers, service)
    if (reading === undefined || container === undefined || container.containerId !== current.containerId || container.state !== 'running'
      || !isConfirmedUpdate(service, container)) break
    earliestMs = reading.atMs
  }
  return latest.atMs - earliestMs
}

export function decideVerifying(input: VerifyingInput): Decision {
  // Instantané vide : aucun conteneur relevé avant le PUT (stack absente du relevé, nom de projet compose différent du
  // nom Portainer). Rien ne peut prouver la seconde condition du §3.1, et attendre n'y changerait rien : unknown
  // (E009) aussitôt, même si Portainer a réussi.
  if (input.services.length === 0) return { state: 'unknown', code: 'E009', reason: 'empty-snapshot' }
  const expected = input.services.filter(s => s.expectsChange)
  const latest = input.readings.at(-1)
  const previous = input.readings.at(-2)

  // Signal positif d'échec : un conteneur recréé sur une nouvelle image, arrêté ou en boucle (deux relevés).
  if (latest !== undefined) {
    for (const service of expected) {
      const container = findContainer(latest.containers, service)
      if (container === undefined || !isRecreatedOnNewImage(service, container)) continue
      if (container.state === 'exited' || container.state === 'dead') {
        return { state: 'error', code: 'E028', reason: 'updated-container-stopped' }
      }
      const before = previous === undefined ? undefined : findContainer(previous.containers, service)
      if (container.state === 'restarting' && before?.state === 'restarting' && before.containerId === container.containerId) {
        return { state: 'error', code: 'E028', reason: 'updated-container-restarting' }
      }
    }
  }

  // Instantané non vide sans conteneur dont l'image change : la seconde condition du §3.1 n'attend rien.
  if (expected.length === 0) return { state: 'success', code: null, reason: 'no-update-expected' }

  const confirmed = expected.every(service => {
    const span = confirmedRunningSpanMs(service, input.readings)
    return span !== null && span >= RUNNING_CONFIRMATION_SPAN_MS
  })
  if (confirmed) return { state: 'success', code: null, reason: 'containers-confirmed' }

  if (input.nowMs >= input.deadlineMs) return { state: 'unknown', code: 'E009', reason: 'verifying-deadline' }
  return { state: 'verifying', code: null, reason: 'waiting' }
}
