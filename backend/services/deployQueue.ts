import { randomUUID } from 'node:crypto'
import { sql, type ExpressionBuilder, type Kysely } from 'kysely'
import { db } from '../db/client'
import type { DB, DeployJobStatus } from '../db/schema'
import { logger } from '../logger'
import { env } from '../config/env'
import { errorCodeIn, errorRef, type ErrorCode } from '../errors/catalog'
import { describeError } from '../lib/describeError'
import { errorMessage } from '../lib/errorMessage'
import { isExcludedStack } from '../lib/stackExclusion'
import {
  redeployStack,
  readStackDeployStatus,
  getStackIdentity,
  getStacksForEnvironment,
  getEnvironments,
  getEnvironmentPlatform,
  type DiscoveredService,
  type DiscoveredStack,
} from './portainer'
import { getRemoteDigest, getResolutionStatus, setResolutionStatus, type TargetPlatform } from './registry'
import { resolveEffectiveImageRef } from './composeResolver'
import { cacheKeyFor, normalizeImageRef } from './imageVersion'
import { deriveLocalDigest, writeComparison } from './digestCache'
import { sendDeployNotification } from './ntfy'
import { getHoistBlocker, getPortainerStatus } from './portainerStatus'
import { assertNoLocalBuild } from './localBuild'
import { snapshotService, type ServiceSnapshotRow } from './deploySnapshot'
import { logRollbackReferences, repositoryOf, type RollbackTarget } from './rollbackReference'
import { isDigestPinnedRef } from '../../shared/imageTag'
import {
  classifyPut,
  decideDeploying,
  decideVerifying,
  deployingDeadlineMs,
  DEPLOYING_ASYNC_TIMEOUT_MS,
  DEPLOYING_SYNC_TIMEOUT_MS,
  expectedPortainerMode,
  isConfirmedUpdate,
  observedPortainerMode,
  putOutcomeAfterRestart,
  RUNNING_CONFIRMATION_SPAN_MS,
  type ContainerObservation,
  type ContainerReading,
  type Decision,
  type DecisionReason,
  type DeployResultCode,
  type PutOutcome,
  type PutResult,
  type ServiceSnapshot,
  type StackStatusReading,
} from './deployOutcome'
import { StackDeployConflictError } from '../lib/stackDeployConflictError'
import { PortainerHttpError, RedeployResponseUnreadableError } from '../lib/portainerHttpError'
import { DEPLOY_RESULT_CODES, type DeployJobStatusResponse, type DeployResultCode as ExposedResultCode } from '../../shared/types'

// Relevés de la phase deploying (conception B, D3) : statut de la stack et conteneurs du projet.
export const DEPLOY_OBSERVATION_INTERVAL_MS = 3000

export interface EnqueueResult {
  jobId: string
  alreadyExists: boolean
}

// Colonnes d'un job relues au démarrage : de quoi l'interrompre, reprendre son observation ou envoyer sa notification.
interface PersistedJob {
  id: string
  stack_id: number
  stack_name: string
  environment_id: number
  status: DeployJobStatus
  actor: string | null
  started_at: string | null
  put_sent_at: string | null
  update_date_before: number | null
  portainer_mode: 'sync' | 'async' | 'unknown' | null
  portainer_deploy_t0: number | null
  verifying_since: string | null
  digest_before: string | null
}

type TerminalJobStatus = 'success' | 'error' | 'unknown' | 'interrupted'
const TERMINAL_JOB_STATUSES = ['success', 'error', 'unknown', 'interrupted'] as const satisfies readonly TerminalJobStatus[]

function isTerminalStatus(status: DeployJobStatus): status is TerminalJobStatus {
  return TERMINAL_JOB_STATUSES.some(terminal => terminal === status)
}

// Reprise au démarrage (§3.5) :
//  - queued, ou running sans put_sent_at (rien n'est parti) → interrupted, historique et notification « interrompu » ;
//  - running avec put_sent_at, deploying, verifying → reprise de l'observation avec l'instantané persisté et T0,
//    échéances recalculées depuis put_sent_at ou verifying_since ;
//  - terminal sans notified_at → sa notification, une fois.
// Chaque job est repris en arrière-plan : une lecture de Portainer (qui n'a pas de délai) ne retarde jamais le démarrage.
// Toute fin passe par finishJob, qui n'écrit qu'une fois.
export async function initDeployQueue(): Promise<void> {
  const jobs: PersistedJob[] = await db
    .selectFrom('deploy_jobs')
    .select([
      'id', 'stack_id', 'stack_name', 'environment_id', 'status', 'actor', 'started_at', 'put_sent_at',
      'update_date_before', 'portainer_mode', 'portainer_deploy_t0', 'verifying_since', 'digest_before',
    ])
    .where(eb => eb.or([
      isActiveJob(eb),
      eb.and([eb('status', 'in', TERMINAL_JOB_STATUSES), eb('notified_at', 'is', null)]),
    ]))
    .execute()

  const counts = { interrupted: 0, resumed: 0, notified: 0 }
  for (const job of jobs) {
    const { status } = job
    if (isTerminalStatus(status)) {
      counts.notified++
      runAfterRestart(job, () => notifyOnce(job.id, job.stack_name, status))
    } else if (job.put_sent_at === null) {
      counts.interrupted++
      runAfterRestart(job, () => interruptJob(job))
    } else {
      counts.resumed++
      runAfterRestart(job, () => resumeJob(job))
    }
  }
  if (jobs.length > 0) logger.info(counts, 'Deploy jobs picked up on startup')
}

function runAfterRestart(job: PersistedJob, task: () => Promise<void>): void {
  task().catch((err: unknown) => {
    logger.error(
      { jobId: job.id, stackName: job.stack_name, environmentId: job.environment_id, err: errorMessage(err), cause: describeError(err) },
      'Deploy job pick-up after restart crashed outside its error handling'
    )
  })
}

const INTERRUPTED_MESSAGE = 'Job interrupted - server restarted before the redeploy was sent, nothing was changed'

// Rien n'est parti vers Portainer : interrupted, avec son historique et sa notification.
async function interruptJob(job: PersistedJob): Promise<void> {
  const environmentName = await resolveEnvironmentName(job.environment_id)
  await finishJob({
    jobId: job.id, stackId: job.stack_id, stackName: job.stack_name, environmentId: job.environment_id,
    actor: job.actor ?? 'unknown', put: null, digestBefore: job.digest_before, environmentName,
    jobStartedAt: job.started_at ?? new Date().toISOString(), servicesBefore: [], snapshots: [], lastServices: null,
    decision: { state: 'error', code: null, reason: 'interrupted-before-put' },
    interrupted: true,
  })
}

// Le PUT est parti (put_sent_at validé avant l'envoi) : l'observation reprend là où elle en était, avec l'instantané
// persisté. Échéance déjà passée : une évaluation des preuves, puis success si elles suffisent, sinon unknown.
async function resumeJob(job: PersistedJob): Promise<void> {
  const logCtx = { jobId: job.id, stackName: job.stack_name, environmentId: job.environment_id, actor: job.actor ?? 'unknown' }
  const putSentAt = job.put_sent_at ?? new Date().toISOString()
  const environmentName = await resolveEnvironmentName(job.environment_id)
  const snapshots = await loadSnapshots(job.id)
  const put = putOutcomeAfterRestart(job.portainer_mode, job.portainer_deploy_t0)
  const resumedInVerifying = job.status === 'verifying' && job.verifying_since !== null
  logger.info({ ...logCtx, status: job.status, mode: job.portainer_mode, services: snapshots.length }, 'Deploy job resumed after restart')

  const ctx: ObservationContext = {
    ...logCtx, stackId: job.stack_id, put, putSentAtMs: new Date(putSentAt).getTime(), updateDateBefore: job.update_date_before,
    snapshots, servicesBefore: null, digestBefore: job.digest_before, environmentName,
    jobStartedAt: job.started_at ?? putSentAt, expectedMode: null, portainerVersion: null,
    resumed: { verifyingSinceMs: resumedInVerifying && job.verifying_since !== null ? new Date(job.verifying_since).getTime() : null },
  }
  try {
    await observeAfterPut(ctx)
  } catch (err) {
    logger.error({ ...logCtx, err: errorMessage(err), cause: describeError(err) }, 'Resumed deploy job tracking crashed')
    await finishJob({
      ...logCtx, stackId: job.stack_id, put, digestBefore: job.digest_before, environmentName, jobStartedAt: ctx.jobStartedAt,
      servicesBefore: await servicesBeforeAfterRestart(job.environment_id, job.stack_name, snapshots, null),
      snapshots, lastServices: null,
      decision: { state: 'unknown', code: 'E027', reason: 'tracking-failed' },
    })
  }
}

// Instantané persisté avant le PUT, dans l'ordre de son relevé.
async function loadSnapshots(jobId: string): Promise<ServiceSnapshotRow[]> {
  const rows = await db
    .selectFrom('deploy_job_services')
    .select(['container_name', 'compose_service', 'container_id_before', 'image_id_before', 'expects_change', 'expected_image_id', 'expected_manifest_digest'])
    .where('job_id', '=', jobId)
    .orderBy(sql`rowid`)
    .execute()
  return rows.map(row => ({
    containerName: row.container_name,
    composeService: row.compose_service,
    containerIdBefore: row.container_id_before,
    imageIdBefore: row.image_id_before,
    expectsChange: row.expects_change === 1,
    expectedImageId: row.expected_image_id,
    expectedManifestDigest: row.expected_manifest_digest,
  }))
}

// Services d'avant le PUT, non conservés en mémoire après un redémarrage : reconstitués depuis l'instantané (Id et
// ImageID d'avant, service compose) et la référence d'image relevée maintenant (le compose n'a pas changé). Digest du
// manifeste d'avant inconnu (null). Un service absent du relevé est omis : sans référence d'image, rien à revérifier.
async function servicesBeforeAfterRestart(
  environmentId: number,
  stackName: string,
  snapshots: ServiceSnapshotRow[],
  lastServices: DiscoveredService[] | null
): Promise<DiscoveredService[]> {
  let current = lastServices
  if (current === null) {
    try {
      current = (await getStacksForEnvironment(environmentId)).find(s => s.name === stackName)?.services ?? []
    } catch (err) {
      logger.debug({ stackName, environmentId, err: errorMessage(err) }, 'Containers unreadable while rebuilding the services of a resumed hoist')
      current = []
    }
  }
  const reading = current
  return snapshots.flatMap(snapshot => {
    const now = reading.find(s => s.containerName === snapshot.containerName)
    if (now === undefined) return []
    return [{
      containerId: snapshot.containerIdBefore, containerName: snapshot.containerName, image: now.image,
      imageId: snapshot.imageIdBefore, digest: null, state: 'running',
      ...(snapshot.composeService === null ? {} : { composeService: snapshot.composeService }),
    }]
  })
}

// Job encore en vol (queued/running/deploying) ou dont la vérification en arrière-plan n'est pas terminée
// (verifying) : la fenêtre que garde idx_one_active_job_per_stack (migration 0024).
const ACTIVE_JOB_STATUSES = ['queued', 'running', 'deploying', 'verifying'] as const satisfies readonly DeployJobStatus[]

function isActiveJob(eb: ExpressionBuilder<DB, 'deploy_jobs'>) {
  return eb('status', 'in', ACTIVE_JOB_STATUSES)
}

// Stacks de l'environnement dont un hissage est en cours : blocage 'deploying' de la vue
// (stackView.ts), même fenêtre que le refus DEPLOY_IN_PROGRESS d'enqueueRedeploy.
export async function getActiveDeployStackIds(environmentId: number): Promise<Set<number>> {
  const rows = await db
    .selectFrom('deploy_jobs')
    .select('stack_id')
    .where('environment_id', '=', environmentId)
    .where(isActiveJob)
    .execute()
  return new Set(rows.map(r => r.stack_id))
}

export async function enqueueRedeploy(
  stackId: number,
  stackName: string,
  environmentId: number,
  actor: string
): Promise<EnqueueResult> {
  // Check for existing active job (explicit check - don't rely on SQL constraint).
  // Covers both a job still mid-flight (queued/running/deploying) and one whose background digest
  // verification (verifyDigestsAfterDeploy) hasn't finished yet (verifying) - same window
  // idx_one_active_job_per_stack (migration 0024) guards.
  const existing = await db
    .selectFrom('deploy_jobs')
    .select('id')
    .where('stack_id', '=', stackId)
    .where(isActiveJob)
    .executeTakeFirst()

  if (existing) {
    return { jobId: existing.id, alreadyExists: true }
  }

  const jobId = randomUUID()
  const now = new Date().toISOString()

  await db
    .insertInto('deploy_jobs')
    .values({
      id: jobId,
      stack_id: stackId,
      stack_name: stackName,
      environment_id: environmentId,
      status: 'queued',
      digest_before: null,
      error_message: null,
      started_at: now,
      finished_at: null,
      actor,
    })
    .execute()

  // Fire and forget - processJob runs async
  launchJob(jobId, stackId, stackName, environmentId, actor)

  return { jobId, alreadyExists: false }
}

// Code exposé par l'API : seulement ceux du catalogue que le frontend sait nommer (DEPLOY_RESULT_CODES).
function toResultCode(value: string | null): ExposedResultCode | null {
  return DEPLOY_RESULT_CODES.find(code => code === value) ?? null
}

// Échéance réelle du job (§3.2), jamais plus tôt que la fin possible de sa phase : vérification
// (DEPLOY_TIMEOUT_SECONDS après l'entrée en verifying) ; PUT parti (16 min en asynchrone, 20 min sinon, puis la
// vérification) ; PUT pas encore parti (le PUT peut durer 20 min, puis la vérification).
function jobDeadlineMs(row: { started_at: string | null; put_sent_at: string | null; portainer_mode: string | null; verifying_since: string | null }): number {
  const verifyMs = env.DEPLOY_TIMEOUT_SECONDS * 1000
  if (row.verifying_since !== null) return new Date(row.verifying_since).getTime() + verifyMs
  if (row.put_sent_at !== null) {
    const deployingMs = row.portainer_mode === 'async' ? DEPLOYING_ASYNC_TIMEOUT_MS : DEPLOYING_SYNC_TIMEOUT_MS
    return new Date(row.put_sent_at).getTime() + deployingMs + verifyMs
  }
  return new Date(row.started_at ?? new Date().toISOString()).getTime() + DEPLOYING_SYNC_TIMEOUT_MS + verifyMs
}

export async function getJobStatus(jobId: string): Promise<DeployJobStatusResponse | null> {
  const row = await db
    .selectFrom('deploy_jobs')
    .select(['status', 'result_code', 'finished_at', 'started_at', 'put_sent_at', 'portainer_mode', 'verifying_since'])
    .where('id', '=', jobId)
    .executeTakeFirst()

  if (!row) return null

  return {
    // deploying et verifying ne sont pas terminaux : le frontend continue de sonder.
    status: row.status,
    code: toResultCode(row.result_code),
    updatedAt: row.finished_at ?? row.started_at ?? new Date().toISOString(),
    deadlineAt: new Date(jobDeadlineMs(row)).toISOString(),
  }
}

// Lance processJob sans l'attendre. Une erreur qui s'en échapperait (écriture SQLite avant son
// try, ou dans son catch) serait une promesse rejetée non gérée, qui arrête le processus Node :
// elle est journalisée. Le job garde son dernier statut persisté - base probablement indisponible,
// donc non corrigé ici - et bloque un nouveau hissage de la stack jusqu'au redémarrage, où
// initDeployQueue l'interrompt (rien envoyé) ou reprend son observation (PUT parti).
function launchJob(jobId: string, stackId: number, stackName: string, environmentId: number, actor: string): void {
  processJob(jobId, stackId, stackName, environmentId, actor).catch((err: unknown) => {
    logger.error(
      { jobId, stackName, environmentId, err: errorMessage(err), cause: describeError(err) },
      'Deploy job crashed outside its error handling'
    )
  })
}

async function resolveEnvironmentName(environmentId: number): Promise<string> {
  try {
    const environments = await getEnvironments()
    return environments.find(e => e.id === environmentId)?.name ?? environmentId.toString()
  } catch (err) {
    logger.warn({ environmentId, err: errorMessage(err) }, 'Failed to resolve environment name for deploy history')
    return environmentId.toString()
  }
}

async function processJob(
  jobId: string,
  stackId: number,
  enqueuedStackName: string,
  enqueuedEnvironmentId: number,
  actor: string
): Promise<void> {
  const runningCount = await countRunning(enqueuedEnvironmentId)
  if (runningCount >= env.MAX_CONCURRENT_DEPLOYS_PER_ENV) {
    // Reschedule after a short delay
    await sleep(5000)
    launchJob(jobId, stackId, enqueuedStackName, enqueuedEnvironmentId, actor)
    return
  }

  // Identité relue par la route : conservée pour l'historique et la notification si la relecture
  // ci-dessous échoue.
  let stackName = enqueuedStackName
  let environmentId = enqueuedEnvironmentId

  const jobStartedAt = new Date().toISOString()

  await db
    .updateTable('deploy_jobs')
    .set({ status: 'running' })
    .where('id', '=', jobId)
    .execute()

  let digestBefore: string | null = null
  // sent.at n'est écrit qu'une fois l'intention validée en base, juste avant l'envoi du PUT : une erreur levée
  // alors qu'il est encore nul est un refus avant le PUT (rien n'est parti) ; levée après, le PUT a pu déployer.
  const sent: { at: string | null; updateDateBefore: number | null } = { at: null, updateDateBefore: null }
  let put: PutOutcome | null = null
  // Services relevés avant le PUT et leur instantané : la fin du job (historique, cache) en a besoin, y compris
  // après une panne du suivi.
  let servicesBefore: DiscoveredService[] = []
  let snapshots: ServiceSnapshotRow[] = []

  let environmentName = await resolveEnvironmentName(environmentId)

  try {
    // Défense en profondeur, en plus du refus de la route : un job en attente d'un créneau peut
    // démarrer après que l'état Portainer a changé. Rien n'est lu ni écrit côté Portainer.
    const blocker = getHoistBlocker()
    if (blocker) {
      throw new Error(`Hoisting blocked - Portainer status is ${blocker.portainerStatus}, nothing was sent ${errorRef(blocker.code)}`)
    }

    // Défense en profondeur, en plus du refus de la route : l'identité est relue au démarrage du
    // job, et aucune écriture ne part vers Portainer pour une stack exclue.
    const identity = await getStackIdentity(stackId)
    stackName = identity.name
    if (identity.environmentId !== environmentId) {
      environmentId = identity.environmentId
      environmentName = await resolveEnvironmentName(environmentId)
    }
    if (isExcludedStack(stackName)) {
      throw new Error(`Stack ${stackName} is excluded from hoisting, nothing was sent ${errorRef('E020')}`)
    }
    // Défense en profondeur, en plus du refus de la route (E021) : le compose a pu changer pendant
    // l'attente d'un créneau.
    await assertNoLocalBuild(stackId, environmentId)

    // Capture per-service digest before redeploy (looked up by stack name, not by raw image reference).
    // Illisible (StacksReadError) → aucun hissage à l'aveugle, même refus que les autres lectures
    // préalables (E018) : rien n'est encore parti vers Portainer.
    let stacksBefore: DiscoveredStack[]
    try {
      stacksBefore = await getStacksForEnvironment(environmentId)
    } catch (err) {
      throw new Error(
        `Unable to read containers of environment ${environmentId.toString()} before redeploy - redeploy aborted, nothing was sent ${errorRef('E018')}`,
        { cause: err }
      )
    }
    const stackBefore = stacksBefore.find(s => s.name === stackName)
    servicesBefore = stackBefore?.services ?? []
    digestBefore = servicesBefore[0]?.digest ?? null

    // Instantané par service (conception B, §4), validé en base avec put_sent_at et update_date_before
    // avant l'envoi du PUT : un arrêt brutal pendant le PUT ne perd pas l'intention.
    const built = await buildServiceSnapshots(servicesBefore, stackBefore?.portainerStackId ?? stackId, environmentId)
    snapshots = built.snapshots
    const portainerVersion = getPortainerStatus().version
    const expectedMode = expectedPortainerMode(portainerVersion)
    const logCtx = { jobId, stackName, environmentId, actor }
    logger.info(
      { ...logCtx, expectedMode, services: snapshots.length, servicesToUpdate: snapshots.filter(s => s.expectsChange).length },
      'Deploy job started'
    )
    // Référence de retour arrière de chaque service à mettre à jour (T4), avant le PUT. Ne lève jamais.
    await logRollbackReferences(logCtx, built.rollbackTargets)

    let putResult: PutResult
    try {
      const outcome = await redeployStack(stackId, environmentId, {
        beforePut: async ({ updateDateBefore }) => {
          sent.at = await persistBeforePut(jobId, snapshots, updateDateBefore, digestBefore)
          sent.updateDateBefore = updateDateBefore
        },
      })
      putResult = { kind: 'ok', response: outcome.response }
    } catch (err) {
      if (sent.at === null) throw err
      putResult = putResultFromError(err)
    }

    // redeployStack appelle toujours beforePut avant d'envoyer : un retour sans cet appel trahit un contrat rompu.
    if (sent.at === null) throw new Error('redeployStack returned without validating the intent before the PUT')
    put = classifyPut(putResult)
    await observeAfterPut({
      ...logCtx, stackId, put, putSentAtMs: new Date(sent.at).getTime(), updateDateBefore: sent.updateDateBefore,
      snapshots, servicesBefore, digestBefore, environmentName, jobStartedAt, expectedMode, portainerVersion, resumed: null,
    })
  } catch (err) {
    const failure = errorMessage(err)
    if (sent.at !== null) {
      // Panne après l'envoi du PUT (écriture en base pendant le suivi, relevé qui lève hors de sa garde) :
      // Portainer a pu déployer, ni succès ni échec n'est prouvé.
      logger.error({ jobId, stackName, environmentId, err: failure, cause: describeError(err) }, 'Deploy job tracking crashed after the PUT was sent')
      await finishJob({
        jobId, stackId, stackName, environmentId, actor, put, digestBefore, environmentName, jobStartedAt,
        servicesBefore, snapshots, lastServices: null,
        decision: { state: 'unknown', code: 'E027', reason: 'tracking-failed' },
      })
      return
    }
    if (failure === 'PORTAINER_HTTP_ERROR_500') {
      logger.error({
        jobId, stackId, stackName, environmentId,
        statusCode: 500,
        cause: describeError(err),
      }, 'Portainer returned 500 on redeploy')
    } else {
      logger.error({ jobId, stackName, environmentId, err: failure, cause: describeError(err) }, 'Deploy job failed')
    }
    // Refus avant le PUT (rien n'est parti) : même fin que les autres, avec le code du refus quand il en cite un.
    await finishJob({
      jobId, stackId, stackName, environmentId, actor, put: null, digestBefore, environmentName, jobStartedAt,
      servicesBefore, snapshots, lastServices: null,
      decision: { state: 'error', code: null, reason: 'refused-before-put' },
      refusal: { code: errorCodeIn(failure), message: failure },
    })
  }
}

interface ObservationContext {
  jobId: string
  stackId: number
  stackName: string
  environmentId: number
  actor: string
  put: PutOutcome
  putSentAtMs: number
  updateDateBefore: number | null
  snapshots: ServiceSnapshotRow[]
  // Services relevés avant le PUT ; null après un redémarrage (non conservés) : reconstitués à la fin du job.
  servicesBefore: DiscoveredService[] | null
  digestBefore: string | null
  environmentName: string
  jobStartedAt: string
  expectedMode: 'sync' | 'async' | null
  portainerVersion: string | null
  // Reprise après un redémarrage (§3.5) : entrée en verifying persistée (null : reprise en deploying) ; null pour un
  // job lancé par ce processus.
  resumed: { verifyingSinceMs: number | null } | null
}

// Après l'envoi du PUT : phase deploying (sauf reprise en verifying), phase verifying, puis fin du job. Partagée par
// le job lancé ici et par sa reprise après un redémarrage.
async function observeAfterPut(ctx: ObservationContext): Promise<void> {
  const { jobId, stackId, stackName, environmentId, actor, put } = ctx
  const logCtx = { jobId, stackName, environmentId, actor }
  const services = ctx.snapshots.map(toServiceSnapshot)
  const finish = async (decision: Decision, lastServices: DiscoveredService[] | null): Promise<void> => {
    const servicesBefore = ctx.servicesBefore ?? await servicesBeforeAfterRestart(environmentId, stackName, ctx.snapshots, lastServices)
    await finishJob({
      ...logCtx, stackId, decision, put, digestBefore: ctx.digestBefore, environmentName: ctx.environmentName,
      jobStartedAt: ctx.jobStartedAt, servicesBefore, snapshots: ctx.snapshots, lastServices,
    })
  }

  let verifyingSinceMs = ctx.resumed?.verifyingSinceMs ?? null
  if (verifyingSinceMs === null) {
    const decision = await trackDeploying({
      ...logCtx, stackId, put, putSentAtMs: ctx.putSentAtMs, updateDateBefore: ctx.updateDateBefore, services,
      expectedMode: ctx.expectedMode, portainerVersion: ctx.portainerVersion, readFirst: ctx.resumed !== null,
    })
    if (decision.state === 'error' || decision.state === 'unknown') {
      await finish(decision, null)
      return
    }

    // Portainer a réussi : phase verifying (§3.1, D1), jusqu'à la preuve que chaque conteneur dont l'image change
    // tourne sur la nouvelle image, un signal d'échec (E028) ou l'échéance DEPLOY_TIMEOUT_SECONDS (E009).
    const verifyingSince = new Date().toISOString()
    await db
      .updateTable('deploy_jobs')
      .set({ status: 'verifying', verifying_since: verifyingSince })
      .where('id', '=', jobId)
      .execute()
    logger.debug({ ...logCtx, reason: decision.reason }, 'Deploy job verifying')
    verifyingSinceMs = new Date(verifyingSince).getTime()
  }

  // Reprise en verifying après son échéance : une évaluation, qui exige par définition (D1) deux relevés running
  // espacés de RUNNING_CONFIRMATION_SPAN_MS.
  const deadlineMs = Math.max(
    verifyingSinceMs + env.DEPLOY_TIMEOUT_SECONDS * 1000,
    ctx.resumed === null ? 0 : Date.now() + RUNNING_CONFIRMATION_SPAN_MS
  )
  const verification = await trackVerifying({ ...logCtx, services, deadlineMs })
  await finish(verification.decision, verification.lastServices)
}

// Ce que l'appelant a obtenu d'un PUT parti (redeployStack a appelé beforePut), avant classement (§3.3).
function putResultFromError(err: unknown): PutResult {
  if (err instanceof StackDeployConflictError) return { kind: 'conflict' }
  // 2xx au corps illisible : PUT accepté, réponse inexploitable (mode non établi).
  if (err instanceof RedeployResponseUnreadableError) return { kind: 'ok', response: null }
  if (err instanceof PortainerHttpError) return { kind: 'http-error', status: err.status, fromPortainer: err.fromPortainer }
  // Délai (AbortSignal.timeout), coupure, erreur réseau : aucune réponse, le PUT a pu être traité.
  return { kind: 'no-response' }
}

function toServiceSnapshot(row: ServiceSnapshotRow): ServiceSnapshot {
  return {
    containerName: row.containerName,
    expectsChange: row.expectsChange,
    containerIdBefore: row.containerIdBefore,
    imageIdBefore: row.imageIdBefore,
    expectedImageId: row.expectedImageId,
    expectedManifestDigest: row.expectedManifestDigest,
  }
}

async function readContainersOfStack(environmentId: number, stackName: string): Promise<ContainerObservation[]> {
  const stacks = await getStacksForEnvironment(environmentId)
  return (stacks.find(s => s.name === stackName)?.services ?? []).map(toContainerObservation)
}

interface DeployingContext {
  jobId: string
  stackId: number
  stackName: string
  environmentId: number
  actor: string
  put: PutOutcome
  putSentAtMs: number
  updateDateBefore: number | null
  services: ServiceSnapshot[]
  expectedMode: 'sync' | 'async' | null
  portainerVersion: string | null
  // Reprise après un redémarrage : un relevé avant la première décision (l'échéance peut être déjà passée).
  readFirst: boolean
}

// Phase deploying (§3.2 à §3.4) : issue du PUT persistée, puis relevés toutes les 3 s jusqu'à une décision.
// Un relevé illisible ne change rien (le dernier relevé lisible est gardé), seule l'échéance tranche.
async function trackDeploying(ctx: DeployingContext): Promise<Decision> {
  const { jobId, stackId, stackName, environmentId, actor, put } = ctx
  const logCtx = { jobId, stackName, environmentId, actor }
  const mode = observedPortainerMode(put)

  await db
    .updateTable('deploy_jobs')
    .set({
      status: 'deploying',
      portainer_mode: mode,
      portainer_deploy_t0: put.kind === 'async-accepted' ? put.t0 : null,
    })
    .where('id', '=', jobId)
    .execute()

  if (ctx.expectedMode !== null && (mode === 'sync' || mode === 'async') && mode !== ctx.expectedMode) {
    logger.warn(
      { ...logCtx, expectedMode: ctx.expectedMode, observedMode: mode, portainerVersion: ctx.portainerVersion },
      'Portainer redeploy mode differs from the one expected for its version - following the PUT response'
    )
  }
  const fallbackReason = put.kind === 'unknown'
    ? 'put-outcome-unknown'
    : put.kind === 'async-accepted' && put.t0 === null ? 'async-without-t0' : null
  if (fallbackReason !== null) {
    logger.info({ ...logCtx, reason: fallbackReason }, 'Deploy tracking without a decisive Portainer signal - falling back to proofs')
  }

  const deadlineMs = deployingDeadlineMs(ctx.putSentAtMs, put)
  let stackStatus: StackStatusReading | null = null
  let containers: ContainerObservation[] | null = null
  const read = async (): Promise<void> => {
    try {
      stackStatus = await readStackDeployStatus(stackId)
    } catch (err) {
      logger.debug({ ...logCtx, err: errorMessage(err) }, 'Stack deployment status unreadable while tracking the hoist')
    }
    try {
      containers = await readContainersOfStack(environmentId, stackName)
    } catch (err) {
      logger.debug({ ...logCtx, err: errorMessage(err) }, 'Containers unreadable while tracking the hoist')
    }
  }
  if (ctx.readFirst) await read()
  let lastReason: DecisionReason | null = null
  for (;;) {
    const decision = decideDeploying({
      put, nowMs: Date.now(), deadlineMs, updateDateBefore: ctx.updateDateBefore, stackStatus, services: ctx.services, containers,
    })
    if (decision.reason !== lastReason) {
      logger.debug({ ...logCtx, state: decision.state, reason: decision.reason }, 'Deploy job tracking decision')
      lastReason = decision.reason
    }
    if (decision.state !== 'deploying') return decision

    await sleep(DEPLOY_OBSERVATION_INTERVAL_MS)
    await read()
  }
}

interface VerifyingContext {
  jobId: string
  stackName: string
  environmentId: number
  actor: string
  services: ServiceSnapshot[]
  deadlineMs: number
}

// Phase verifying (§3.1, §3.2, D1) : un relevé des conteneurs dès l'entrée, puis toutes les 3 s, jusqu'à une
// décision. Échéance : DEPLOY_TIMEOUT_SECONDS après l'entrée (fixée par l'appelant). Un relevé illisible ne change rien.
async function trackVerifying(ctx: VerifyingContext): Promise<{ decision: Decision; lastServices: DiscoveredService[] | null }> {
  const { jobId, stackName, environmentId, actor } = ctx
  const logCtx = { jobId, stackName, environmentId, actor }
  const { deadlineMs } = ctx
  const readings: ContainerReading[] = []
  let lastServices: DiscoveredService[] | null = null
  for (;;) {
    try {
      const stacks = await getStacksForEnvironment(environmentId)
      lastServices = stacks.find(s => s.name === stackName)?.services ?? []
      readings.push({ atMs: Date.now(), containers: lastServices.map(toContainerObservation) })
    } catch (err) {
      logger.debug({ ...logCtx, err: errorMessage(err) }, 'Containers unreadable while verifying the hoist')
    }
    const decision = decideVerifying({ nowMs: Date.now(), deadlineMs, services: ctx.services, readings })
    if (decision.state !== 'verifying') return { decision, lastServices }
    await sleep(DEPLOY_OBSERVATION_INTERVAL_MS)
  }
}

// Message du résultat (error_message) : fixe par code, jamais un texte de Portainer.
const RESULT_MESSAGES: Record<DeployResultCode, string> = {
  E009: `Updated containers not observed on the new image within the verification delay ${errorRef('E009')}`,
  E024: `Portainer reported that the deployment failed ${errorRef('E024')}`,
  E025: `A deployment of the stack was already in progress in Portainer - nothing was deployed by ShipKeeper ${errorRef('E025')}`,
  E027: `Hoist result could not be proven ${errorRef('E027')}`,
  E028: `An updated container is stopped or restarting after the deployment ${errorRef('E028')}`,
}

// Résultats où Portainer a pu déployer sans que le succès soit prouvé : les images attendues sont remises en
// revérification (chemin E009 de settleUnverifiedService). E024 et E025 : rien n'a été déployé.
const UNPROVEN_DEPLOYMENT_CODES: ReadonlySet<DeployResultCode> = new Set(['E009', 'E027', 'E028'])

interface FinishParams {
  jobId: string
  stackId: number
  stackName: string
  environmentId: number
  actor: string
  decision: Decision
  // null : panne avant le classement de la réponse du PUT.
  put: PutOutcome | null
  digestBefore: string | null
  environmentName: string
  jobStartedAt: string
  servicesBefore: DiscoveredService[]
  snapshots: ServiceSnapshotRow[]
  // Dernier relevé lisible de la stack ; null si la phase verifying n'en a fait aucun.
  lastServices: DiscoveredService[] | null
  // Refus avant l'envoi du PUT : error, avec le code cité par le refus et son message (texte de ShipKeeper).
  refusal?: { code: ErrorCode | null; message: string }
  // Job interrompu par un redémarrage avant l'envoi du PUT (initDeployQueue) : interrupted, rien n'a été modifié.
  interrupted?: boolean
}

// Fin de tout job lancé (refus avant le PUT compris) : statut, code et message, résultat par service et historique dans une seule
// transaction, écrite seulement si le job est encore actif ; puis notification, journal de fin (§3.7) et
// rafraîchissement du cache en arrière-plan. Une panne dans la transaction n'en laisse rien (le job reste actif, son
// appelant le termine en unknown) ; un job déjà terminé n'est jamais réécrit, ni son historique ni sa notification
// répétés.
async function finishJob(p: FinishParams): Promise<void> {
  const { jobId, stackName, environmentId, actor, decision } = p
  const state: TerminalJobStatus = p.interrupted === true
    ? 'interrupted'
    : decision.state === 'success' ? 'success' : decision.state === 'unknown' ? 'unknown' : 'error'
  const code: ErrorCode | null = p.interrupted === true ? null : p.refusal?.code ?? decision.code
  const message = p.interrupted === true
    ? INTERRUPTED_MESSAGE
    : p.refusal?.message ?? (decision.code === null ? null : RESULT_MESSAGES[decision.code])
  const firstService = p.servicesBefore[0]
  const digestAfter = firstService === undefined ? null : p.lastServices?.find(s => s.containerName === firstService.containerName)?.digest ?? null

  const finished = await db.transaction().execute(async trx => {
    const updated = await trx
      .updateTable('deploy_jobs')
      .set({ status: state, result_code: code, error_message: message, finished_at: new Date().toISOString() })
      .where('id', '=', jobId)
      .where(isActiveJob)
      .executeTakeFirst()
    if (updated.numUpdatedRows === 0n) return false
    if (p.lastServices !== null) await recordServiceOutcomes(trx, jobId, p.snapshots, p.lastServices)
    await insertHistory(trx, jobId, stackName, p.environmentName, p.digestBefore, digestAfter, state, message, p.jobStartedAt, actor, code)
    return true
  })
  if (!finished) {
    logger.warn({ jobId, stackName, environmentId, actor, result: state, code }, 'Deploy job already finished - end of job not written twice')
    return
  }

  // Après l'écriture du statut terminal : la notification décrit un état déjà persisté, et part une seule fois.
  await notifyOnce(jobId, stackName, state)

  const summary = {
    jobId, stackName, environmentId, actor, result: state, code, reason: decision.reason,
    durationMs: Date.now() - new Date(p.jobStartedAt).getTime(), mode: p.put === null ? null : observedPortainerMode(p.put),
  }
  if (state === 'success') logger.info(summary, 'Deploy job finished')
  else logger.warn(summary, `Deploy job finished ${code === null ? '' : errorRef(code)}`.trim())

  refreshCacheAfterHoist(p, state).catch((err: unknown) => {
    logger.warn({ jobId, stackName, environmentId, err: errorMessage(err), cause: describeError(err) }, 'Image cache refresh after the hoist failed - job result left untouched')
  })
}

// Notification de fin, une seule fois par job (§3.2, notified_at) : réservée en base avant l'envoi. Un arrêt avant la
// réservation la laisse au redémarrage, qui l'envoie ; un arrêt entre la réservation et l'envoi la perd (au plus une,
// jamais deux). Fire-and-forget : sendDeployNotification ne lève jamais et borne le réseau par son timeout.
async function notifyOnce(jobId: string, stackName: string, status: TerminalJobStatus): Promise<void> {
  const claimed = await db
    .updateTable('deploy_jobs')
    .set({ notified_at: new Date().toISOString() })
    .where('id', '=', jobId)
    .where('notified_at', 'is', null)
    .executeTakeFirst()
  if (claimed.numUpdatedRows === 0n) return
  void sendDeployNotification({ stackName, status })
}

function toContainerObservation(service: DiscoveredService): ContainerObservation {
  return { containerName: service.containerName, containerId: service.containerId, imageId: service.imageId, manifestDigest: service.digest, state: service.state }
}

// Résultat par service (deploy_job_services.outcome, §4), d'après le dernier relevé : informatif, jamais une preuve.
async function recordServiceOutcomes(trx: Kysely<DB>, jobId: string, snapshots: ServiceSnapshotRow[], lastServices: DiscoveredService[]): Promise<void> {
  for (const snapshot of snapshots) {
    const current = lastServices.find(s => s.containerName === snapshot.containerName)
    const recreated = current !== undefined && current.containerId !== snapshot.containerIdBefore
    const outcome = current === undefined || current.state !== 'running'
      ? 'stopped' as const
      : snapshot.expectsChange && isConfirmedUpdate(toServiceSnapshot(snapshot), toContainerObservation(current))
        ? 'updated' as const
        : recreated ? 'recreated' as const : 'not_recreated' as const
    await trx
      .updateTable('deploy_job_services')
      .set({ container_id_after: current?.containerId ?? null, image_id_after: current?.imageId ?? null, outcome })
      .where('job_id', '=', jobId)
      .where('container_name', '=', snapshot.containerName)
      .execute()
  }
}

// Après la fin du job, sans jamais en changer le résultat :
//  - success : chaque service dont l'image a changé (digest du manifeste ou ImageID) est revérifié auprès du
//    registre (jamais le digest local pris pour le distant) et sa ligne de cache réécrite ;
//  - E009, E027, E028 : les services attendus passent par le chemin E009 (revérification en arrière-plan).
async function refreshCacheAfterHoist(p: FinishParams, state: TerminalJobStatus): Promise<void> {
  const { jobId, stackId, stackName, environmentId } = p
  const unproven = p.decision.code !== null && UNPROVEN_DEPLOYMENT_CODES.has(p.decision.code)
  if (state !== 'success' && !unproven) return
  const platform = await getEnvironmentPlatform(environmentId) ?? undefined

  if (state === 'success') {
    for (const before of p.servicesBefore) {
      const current = p.lastServices?.find(s => s.containerName === before.containerName)
      // Digest d'avant inconnu (null : hôte sans ImageManifestDescriptor, ou job repris après un redémarrage) : l'ImageID décide.
      if (current === undefined || (current.imageId === before.imageId && (before.digest === null || current.digest === before.digest))) continue
      // Épinglée par digest (T5) : jamais comparée au registre.
      if (isDigestPinnedRef(before.image)) continue
      const remote = await getRemoteDigest({ image: before.image, environmentId, imageId: current.imageId, platform, forceRefresh: true })
      await writeComparison(
        cacheKeyFor(normalizeImageRef(before.image)),
        environmentId,
        deriveLocalDigest({ digest: current.digest, imageId: current.imageId }, remote, platform !== undefined),
        remote
      )
    }
    return
  }

  for (const snapshot of p.snapshots.filter(s => s.expectsChange)) {
    const before = p.servicesBefore.find(s => s.containerName === snapshot.containerName)
    if (before === undefined) continue
    const current = p.lastServices?.find(s => s.containerName === snapshot.containerName)
    await settleUnverifiedService(
      { jobId, stackId, stackName, environmentId, platform, cause: p.decision.code === 'E009' ? 'timeout' : 'unproven' },
      before,
      current ?? before
    )
  }
}

interface UnverifiedServiceContext {
  jobId: string
  stackId: number
  stackName: string
  environmentId: number
  platform: TargetPlatform | undefined
  // 'timeout' : DEPLOY_TIMEOUT_SECONDS atteint sans voir l'image attendue (E009) ; 'unproven' : résultat non
  // prouvé (E027) ou conteneur mis à jour arrêté (E028). Même traitement, message distinct.
  cause: 'timeout' | 'unproven'
}

// Service dont la vérification post-déploiement n'a pas abouti (E009) : son entrée de cache est remise
// en état d'être revérifiée - cache_stale, repris par le cron de staleRecheck.ts - ou réglée sur place
// (image confirmée locale, image orpheline résolue ou non via le compose). Seul chemin pour ce cas, partagé
// par la vérification arrivée à son délai et par celle coupée par un redémarrage.
async function settleUnverifiedService(
  context: UnverifiedServiceContext,
  service: DiscoveredService,
  // Conteneur relevé en dernier (ou celui d'avant le PUT) : son image et son Id servent à la résolution par le compose.
  shown: Pick<DiscoveredService, 'image' | 'containerId'>
): Promise<void> {
  const { jobId, stackId, stackName, environmentId, platform, cause } = context
  const normalizedKey = cacheKeyFor(normalizeImageRef(service.image))
  const what = cause === 'timeout'
    ? 'Timed out waiting for container digest to change after redeploy'
    : 'Hoist result not proven - image left for re-verification'
  const logCtx = { jobId, stackId, stackName, environmentId, containerName: service.containerName }

  // A confirmed-local image has no remote digest to ever re-verify - marking it
  // cache_stale would just be cleared as a no-op by staleRecheck's own
  // resolution_status short-circuit on its next cycle. Skip the wasted round trip.
  const resolutionStatus = await getResolutionStatus(normalizedKey, environmentId)

  if (resolutionStatus === 'local') {
    logger.warn(
      { ...logCtx, image: service.image },
      `${what} (image confirmed local - no re-verification needed) ${errorRef('E009')}`
    )
    return
  }

  const {
    image: effectiveImage,
    ref: effectiveRef,
    resolutionAttempted,
    resolved,
  } = await resolveEffectiveImageRef(shown.image, stackId, service.composeService, shown.containerId)
  const effectiveKey = cacheKeyFor(effectiveRef)

  if (resolved) {
    const remote = await getRemoteDigest({
      image: effectiveImage,
      environmentId,
      imageId: service.imageId,
      platform,
      forceRefresh: true,
    })

    // Create-or-update (writeComparison) - effectiveKey is a newly-derived identity: a stack
    // redeployed for the first time (never scanned before) has no row under this key yet.
    // The container never restarted (timeout), or is the current one (restart), so this service's
    // digest/imageId are the true local ones.
    await writeComparison(effectiveKey, environmentId, deriveLocalDigest(service, remote, platform !== undefined), remote)

    logger.warn(
      { ...logCtx, originalImage: service.image, resolvedImage: effectiveImage },
      cause === 'timeout'
        ? `Container did not restart after redeploy but its dangling image was resolved via compose file - cache refreshed under resolved image identity ${errorRef('E009')}`
        : `${what} - dangling image resolved via compose file, cache refreshed under resolved image identity ${errorRef('E009')}`
    )
    return
  }

  if (resolutionAttempted) {
    // Attempted (composeService present, image genuinely dangling) but resolution
    // failed (service absent from compose file, empty image:, or compose file
    // unreachable/invalid) - same write as scanner.ts:109, same value pair.
    await setResolutionStatus(effectiveKey, environmentId, 'unresolved', 'local')
    logger.warn(
      { ...logCtx, image: service.image },
      `${what} - dangling image could not be resolved via compose file, marked unresolved ${errorRef('E009')}`
    )
    return
  }

  logger.warn(
    { ...logCtx, image: service.image },
    `${what} - marking cache entry stale for background re-verification ${errorRef('E009')}`
  )
  await db
    .updateTable('image_digest_cache')
    .set({ cache_stale: 1 })
    .where('image_name', '=', normalizedKey)
    .where('environment_id', '=', environmentId)
    .execute()
}

// Ligne de cache de l'image de chaque service, lue comme le tableau de bord (stackView.ts) : clé de l'image
// déclarée dans le compose pour une image orpheline, sinon de l'image du conteneur.
// Instantané par service, et pour chaque service à mettre à jour, la cible de sa référence de retour arrière :
// dépôt de la référence déclarée (résolue dans le compose pour une image orpheline), jamais celui d'un digest pur.
async function buildServiceSnapshots(
  services: DiscoveredService[],
  portainerStackId: number,
  environmentId: number
): Promise<{ snapshots: ServiceSnapshotRow[]; rollbackTargets: RollbackTarget[] }> {
  const snapshots: ServiceSnapshotRow[] = []
  const rollbackTargets: RollbackTarget[] = []
  for (const service of services) {
    // Référence déclarée, comme la vue (stackView.ts) : le compose prime dès que le conteneur affiche une forme
    // digest (tag avancé sur l'hôte, ou épinglage).
    let image = service.image
    let ref = normalizeImageRef(service.image)
    if (ref.isUntracked || ref.digest !== null) {
      try {
        ({ image, ref } = await resolveEffectiveImageRef(service.image, portainerStackId, service.composeService, service.containerId))
      } catch (err) {
        // Image orpheline non résolue : pas de ligne de cache, le service n'est pas attendu.
        logger.debug({ containerName: service.containerName, err: errorMessage(err) }, 'Dangling image not resolved for the deploy snapshot')
      }
    }
    // Épinglée par digest (T5) : jamais attendue, quelle que soit la ligne de cache de son dépôt.
    const cached = ref.isUntracked || isDigestPinnedRef(image) ? undefined : await db
      .selectFrom('image_digest_cache')
      .select(['remote_digest', 'remote_config_digest'])
      .where('image_name', '=', cacheKeyFor(ref))
      .where('environment_id', '=', environmentId)
      .executeTakeFirst()
    const snapshot = snapshotService(service, cached ?? undefined)
    snapshots.push(snapshot)
    if (snapshot.expectsChange) {
      const resolved = image !== service.image
      rollbackTargets.push({
        service: service.composeService ?? service.containerName,
        image: resolved ? cacheKeyFor(ref) : service.image,
        repository: resolved ? ref.repository : repositoryOf(service.image),
        imageId: service.imageId,
        manifestDigest: service.digest,
      })
    }
  }
  return { snapshots, rollbackTargets }
}

// Une seule transaction, validée avant l'envoi du PUT : put_sent_at (heure de ShipKeeper, base des
// échéances), update_date_before (horloge de Portainer), digest_before (historique, y compris après une reprise)
// et l'instantané.
async function persistBeforePut(jobId: string, snapshots: ServiceSnapshotRow[], updateDateBefore: number | null, digestBefore: string | null): Promise<string> {
  const putSentAt = new Date().toISOString()
  await db.transaction().execute(async trx => {
    await trx
      .updateTable('deploy_jobs')
      .set({ put_sent_at: putSentAt, update_date_before: updateDateBefore, digest_before: digestBefore })
      .where('id', '=', jobId)
      .execute()
    if (snapshots.length === 0) return
    await trx
      .insertInto('deploy_job_services')
      .values(snapshots.map(snapshot => ({
        job_id: jobId,
        container_name: snapshot.containerName,
        compose_service: snapshot.composeService,
        container_id_before: snapshot.containerIdBefore,
        image_id_before: snapshot.imageIdBefore,
        expects_change: snapshot.expectsChange ? 1 as const : 0 as const,
        expected_image_id: snapshot.expectedImageId,
        expected_manifest_digest: snapshot.expectedManifestDigest,
      })))
      .execute()
  })
  return putSentAt
}

async function countRunning(environmentId: number): Promise<number> {
  const result = await db
    .selectFrom('deploy_jobs')
    .select(db.fn.count<number>('id').as('count'))
    .where('environment_id', '=', environmentId)
    // Créneau occupé tant que Portainer travaille pour le job : lectures et PUT (running), puis déploiement (deploying).
    .where('status', 'in', ['running', 'deploying'])
    .executeTakeFirst()

  return Number(result?.count ?? 0)
}

// Lève en cas d'échec : dans la transaction de fin de job, l'annule entière.
async function insertHistory(
  executor: Kysely<DB>,
  jobId: string,
  stackName: string,
  environment: string,
  digestBefore: string | null,
  digestAfter: string | null,
  status: 'success' | 'error' | 'unknown' | 'interrupted',
  errorMessage: string | null,
  startedAt: string,
  actor: string,
  resultCode: ErrorCode | null = null,
): Promise<void> {
  const finishedAt = new Date().toISOString()
  const durationMs = Date.now() - new Date(startedAt).getTime()
  await executor
    .insertInto('deploy_history')
    .values({
      stack_name: stackName,
      environment,
      started_at: startedAt,
      finished_at: finishedAt,
      duration_ms: durationMs,
      status,
      error_message: errorMessage,
      image_before: digestBefore,
      image_after: digestAfter,
      actor,
      job_id: jobId,
      result_code: resultCode,
    })
    .execute()
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}
