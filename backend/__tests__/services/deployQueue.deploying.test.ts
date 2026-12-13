import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest'
import { sql } from 'kysely'
import type { DiscoveredService, RedeployHooks, RedeployOutcome, StackDeployStatus } from '../../services/portainer'

// Phases deploying et verifying (conception B, §3.1 à §3.4, étapes 3c-3 et 3c-4) : issue du PUT classée, persistée (portainer_mode,
// portainer_deploy_t0), puis relevés toutes les 3 s jusqu'à verifying, error ou unknown. Vraie base SQLite en
// mémoire ; Portainer simulé ; horloge simulée (échéances de 16 et 20 min).
// DEPLOY_TIMEOUT_SECONDS réel (180 s) : la phase verifying exige deux relevés running à 10 s d'écart (D1).
const mockEnv = { DB_PATH: ':memory:', MAX_CONCURRENT_DEPLOYS_PER_ENV: 2, DEPLOY_TIMEOUT_SECONDS: 180, excludedStacks: [] as string[] }
vi.mock('../../config/env', () => ({ env: mockEnv }))

vi.mock('../../logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn(), debug: vi.fn() },
}))

vi.mock('../../services/portainer', () => ({
  getStacksForEnvironment: vi.fn(),
  getStackIdentity: vi.fn(),
  getEnvironments: vi.fn().mockResolvedValue([{ id: 1, name: 'host-a' }]),
  getEnvironmentPlatform: vi.fn().mockResolvedValue({ architecture: 'amd64', os: 'linux' }),
  redeployStack: vi.fn(),
  readStackDeployStatus: vi.fn(),
}))
vi.mock('../../services/registry', () => ({
  getResolutionStatus: vi.fn().mockResolvedValue(null),
  getRemoteDigest: vi.fn().mockResolvedValue({ digest: null, fetchFailed: false }),
  setResolutionStatus: vi.fn(),
}))
vi.mock('../../services/composeResolver', async () => {
  const { normalizeImageRef } = await import('../../services/imageVersion')
  return {
    resolveEffectiveImageRef: vi.fn((image: string) => Promise.resolve({ image, ref: normalizeImageRef(image), resolutionAttempted: false, resolved: false })),
  }
})
vi.mock('../../services/ntfy', () => ({ sendDeployNotification: vi.fn().mockResolvedValue(undefined) }))
vi.mock('../../services/portainerStatus', () => ({
  getHoistBlocker: vi.fn().mockReturnValue(null),
  getPortainerStatus: vi.fn().mockReturnValue({ status: 'ok', version: '2.45.2', checkedAt: '2026-11-16T00:00:00.000Z' }),
}))
vi.mock('../../services/localBuild', () => ({ assertNoLocalBuild: vi.fn().mockResolvedValue(undefined) }))

const ENV_ID = 1
const STACK_ID = 12
const UPDATE_DATE_BEFORE = 1_763_000_000
const T0 = 1_763_000_100
const MINUTE = 60_000

const web: DiscoveredService = {
  containerId: 'c-web-old', containerName: 'app-web-1', image: 'nginx:1.27', imageId: 'sha256:web-img-old',
  digest: 'sha256:web-manifest-old', state: 'running', composeService: 'web',
}
const cache: DiscoveredService = {
  containerId: 'c-cache-old', containerName: 'app-cache-1', image: 'redis:7', imageId: 'sha256:cache-img',
  digest: 'sha256:cache-manifest', state: 'running', composeService: 'cache',
}
// Après un hissage réussi : web recréé sur l'image attendue (remote_config_digest), cache inchangé.
const webUpdated: DiscoveredService = { ...web, containerId: 'c-web-new', imageId: 'sha256:web-img-new', digest: 'sha256:web-manifest-new' }

type PutBehaviour = { response: RedeployOutcome['response'] } | { throws: () => Error } | { failsBeforePut: Error }

const syncResponse = { status: 1, deploymentStatus: [] }
const asyncResponse = (t0: number | null) => ({ status: 3, deploymentStatus: t0 === null ? [] : [{ status: 3, time: t0 }] })
const reading = (status: number | null, t0: number | null, updateDate: number | null = UPDATE_DATE_BEFORE): StackDeployStatus =>
  ({ status, deploymentStatus: t0 === null ? [] : [{ status: status ?? 0, time: t0 }], updateDate })

async function portainer(): Promise<typeof import('../../services/portainer')> {
  return import('../../services/portainer')
}

// Stack relevée avant le PUT, puis à chaque relevé suivant (after).
async function stubStacks(after: DiscoveredService[]): Promise<void> {
  const p = await portainer()
  const asStack = (services: DiscoveredService[]) =>
    [{ name: 'app', environmentId: ENV_ID, portainerStackId: STACK_ID, isManaged: true, gitManaged: false, services }]
  vi.mocked(p.getStacksForEnvironment).mockResolvedValueOnce(asStack([web, cache])).mockResolvedValue(asStack(after))
}

async function stubPut(behaviour: PutBehaviour): Promise<void> {
  const p = await portainer()
  vi.mocked(p.redeployStack).mockImplementation(async (_stackId: number, _environmentId: number, hooks: RedeployHooks = {}) => {
    if ('failsBeforePut' in behaviour) throw behaviour.failsBeforePut
    await hooks.beforePut?.({ updateDateBefore: UPDATE_DATE_BEFORE })
    if ('throws' in behaviour) throw behaviour.throws()
    return { updateDateBefore: UPDATE_DATE_BEFORE, response: behaviour.response }
  })
}

async function stubReadings(...readings: (StackDeployStatus | Error)[]): Promise<void> {
  const p = await portainer()
  const mock = vi.mocked(p.readStackDeployStatus)
  for (const r of readings.slice(0, -1)) {
    if (r instanceof Error) mock.mockRejectedValueOnce(r)
    else mock.mockResolvedValueOnce(r)
  }
  const last = readings.at(-1)
  if (last instanceof Error) mock.mockRejectedValue(last)
  else if (last !== undefined) mock.mockResolvedValue(last)
}

type JobRow = Record<string, unknown> & { status: string }

async function job(jobId: string): Promise<JobRow> {
  const { db } = await import('../../db/client')
  return db.selectFrom('deploy_jobs').selectAll().where('id', '=', jobId).executeTakeFirstOrThrow()
}

async function start(stackId = STACK_ID): Promise<string> {
  const { enqueueRedeploy } = await import('../../services/deployQueue')
  return (await enqueueRedeploy(stackId, 'app', ENV_ID, 'alice')).jobId
}

// Fait avancer l'horloge simulée jusqu'à un statut terminal, sans dépasser maxMs.
async function settle(jobId: string, maxMs = 25 * MINUTE, stepMs = 1000): Promise<JobRow> {
  for (let elapsed = 0; elapsed <= maxMs; elapsed += stepMs) {
    const row = await job(jobId)
    if (['success', 'error', 'unknown', 'interrupted'].includes(row.status)) return row
    await vi.advanceTimersByTimeAsync(stepMs)
  }
  throw new Error(`job ${jobId} not terminal after ${maxMs.toString()} ms: ${(await job(jobId)).status}`)
}

async function history(jobId: string): Promise<Record<string, unknown> | undefined> {
  const { db } = await import('../../db/client')
  return db.selectFrom('deploy_history').selectAll().where('job_id', '=', jobId).executeTakeFirst()
}

describe('processJob : phase deploying', () => {
  beforeAll(async () => {
    const { runMigrations } = await import('../../db/client')
    await runMigrations()
  })

  beforeEach(async () => {
    vi.clearAllMocks()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    vi.setSystemTime(new Date('2026-11-16T10:00:00.000Z'))
    mockEnv.MAX_CONCURRENT_DEPLOYS_PER_ENV = 2
    const p = await portainer()
    vi.mocked(p.getStackIdentity).mockResolvedValue({ name: 'app', environmentId: ENV_ID })
    vi.mocked(p.readStackDeployStatus).mockReset()
    vi.mocked(p.getStacksForEnvironment).mockReset()
    const { getPortainerStatus } = await import('../../services/portainerStatus')
    vi.mocked(getPortainerStatus).mockReturnValue({ status: 'ok', version: '2.45.2', checkedAt: '2026-11-16T00:00:00.000Z' })
    const { db } = await import('../../db/client')
    await sql`DROP TRIGGER IF EXISTS fail_portainer_mode`.execute(db)
    await db.deleteFrom('deploy_jobs').execute()
    await db.deleteFrom('deploy_history').execute()
    await db.deleteFrom('image_digest_cache').execute()
    // web : mise à jour connue (expects_change), image attendue sha256:web-img-new ; cache : à jour.
    await db.insertInto('image_digest_cache').values([
      { image_name: 'library/nginx:1.27', environment_id: ENV_ID, cache_stale: 0, remote_digest: 'sha256:web-manifest-new', remote_config_digest: 'sha256:web-img-new' },
      { image_name: 'library/redis:7', environment_id: ENV_ID, cache_stale: 0, remote_digest: 'sha256:cache-manifest', remote_config_digest: 'sha256:cache-img' },
    ]).execute()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('synchrone (200 sans Status 3) : verifying aussitôt, aucun relevé de statut, puis success', async () => {
    await stubStacks([webUpdated, cache])
    await stubPut({ response: syncResponse })

    const jobId = await start()
    const done = await settle(jobId)

    expect(done).toMatchObject({ status: 'success', portainer_mode: 'sync', portainer_deploy_t0: null, result_code: null })
    expect(typeof done['verifying_since']).toBe('string')
    expect(vi.mocked((await portainer()).readStackDeployStatus)).not.toHaveBeenCalled()
    expect(await history(jobId)).toMatchObject({ status: 'success', result_code: null })
    const { sendDeployNotification } = await import('../../services/ntfy')
    expect(sendDeployNotification).toHaveBeenCalledWith({ stackName: 'app', status: 'success' })
  })

  it('asynchrone : T0 persisté, deploying tant que Status 3, puis Status 1 avec T0 → success', async () => {
    await stubStacks([webUpdated, cache])
    await stubPut({ response: asyncResponse(T0) })
    await stubReadings(reading(3, T0), reading(3, T0), reading(1, T0))

    const jobId = await start()
    await vi.advanceTimersByTimeAsync(4000)
    expect(await job(jobId)).toMatchObject({ status: 'deploying', portainer_mode: 'async', portainer_deploy_t0: T0 })

    const done = await settle(jobId)

    expect(done.status).toBe('success')
    expect(vi.mocked((await portainer()).readStackDeployStatus).mock.calls.length).toBeGreaterThanOrEqual(3)
    expect(vi.mocked((await portainer()).readStackDeployStatus)).toHaveBeenCalledWith(STACK_ID)
  })

  it('asynchrone : Status 4 avec T0 → error E024, historique et notification d\'échec', async () => {
    await stubStacks([web, cache])
    await stubPut({ response: asyncResponse(T0) })
    await stubReadings(reading(4, T0))

    const jobId = await start()
    const done = await settle(jobId)

    expect(done).toMatchObject({ status: 'error', result_code: 'E024', portainer_mode: 'async' })
    expect(done['error_message']).toContain('docs/errors.md#e024')
    expect(await history(jobId)).toMatchObject({ status: 'error', result_code: 'E024' })
    const { sendDeployNotification } = await import('../../services/ntfy')
    expect(sendDeployNotification).toHaveBeenCalledWith({ stackName: 'app', status: 'error' })
  })

  it('asynchrone : un autre déploiement (T0 différent) → unknown E027 sans attendre l\'échéance', async () => {
    await stubStacks([webUpdated, cache])
    await stubPut({ response: asyncResponse(T0) })
    await stubReadings(reading(1, T0 + 50))

    const jobId = await start()
    const done = await settle(jobId, MINUTE)

    expect(done).toMatchObject({ status: 'unknown', result_code: 'E027' })
  })

  it('409 de Portainer → error E025, aucun mode (rien déployé), aucun relevé', async () => {
    const { StackDeployConflictError } = await import('../../lib/stackDeployConflictError')
    await stubStacks([web, cache])
    await stubPut({ throws: () => new StackDeployConflictError('{"message":"Unable to update stack"}') })

    const jobId = await start()
    const done = await settle(jobId)

    expect(done).toMatchObject({ status: 'error', result_code: 'E025', portainer_mode: null })
    expect(typeof done['put_sent_at']).toBe('string')
    expect(vi.mocked((await portainer()).readStackDeployStatus)).not.toHaveBeenCalled()
  })

  it('erreur HTTP au format Portainer (500) → error E024', async () => {
    const { PortainerHttpError } = await import('../../lib/portainerHttpError')
    await stubStacks([web, cache])
    await stubPut({ throws: () => new PortainerHttpError('PORTAINER_HTTP_ERROR_500', 500, true, '{"message":"Unable to deploy stack"}') })

    const done = await settle(await start())

    expect(done).toMatchObject({ status: 'error', result_code: 'E024', portainer_mode: null })
  })

  it('502 d\'un intermédiaire (sans corps Portainer) : issue inconnue, repli par les conteneurs → success', async () => {
    const { PortainerHttpError } = await import('../../lib/portainerHttpError')
    await stubStacks([webUpdated, cache])
    await stubPut({ throws: () => new PortainerHttpError('PORTAINER_HTTP_ERROR_502', 502, false, '<html>Bad Gateway</html>') })
    // 2.39 : pas de DeploymentStatus, UpdateDate encore inchangé ; seuls les conteneurs prouvent.
    await stubReadings(reading(1, null))

    const jobId = await start()
    const done = await settle(jobId)

    expect(done).toMatchObject({ status: 'success', portainer_mode: 'unknown' })
    const { logger } = await import('../../logger')
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ jobId, reason: 'put-outcome-unknown' }),
      expect.stringContaining('falling back to proofs')
    )
  })

  it('PUT sans réponse (coupure) et aucune preuve : deploying jusqu\'à 20 min, puis unknown E027 (historique et notification)', async () => {
    await stubStacks([web, cache])
    await stubPut({ throws: () => new TypeError('fetch failed') })
    await stubReadings(reading(1, null))

    const jobId = await start()
    await vi.advanceTimersByTimeAsync(19 * MINUTE)
    expect((await job(jobId)).status).toBe('deploying')

    const done = await settle(jobId, 2 * MINUTE)

    expect(done).toMatchObject({ status: 'unknown', result_code: 'E027', portainer_mode: 'unknown' })
    expect(await history(jobId)).toMatchObject({ status: 'unknown', result_code: 'E027' })
    const { sendDeployNotification } = await import('../../services/ntfy')
    expect(sendDeployNotification).toHaveBeenCalledWith({ stackName: 'app', status: 'unknown' })
  })

  it('asynchrone, Portainer illisible pendant tout le suivi : deploying jusqu\'à 16 min, puis unknown E027', async () => {
    await stubStacks([web, cache])
    const p = await portainer()
    await stubPut({ response: asyncResponse(T0) })
    await stubReadings(new Error('Unable to read stack 12 deployment status from Portainer'))
    vi.mocked(p.getStacksForEnvironment).mockReset()
      .mockResolvedValueOnce([{ name: 'app', environmentId: ENV_ID, portainerStackId: STACK_ID, isManaged: true, gitManaged: false, services: [web, cache] }])
      .mockRejectedValue(new Error('stacks unreadable'))

    const jobId = await start()
    await vi.advanceTimersByTimeAsync(15 * MINUTE)
    expect((await job(jobId)).status).toBe('deploying')

    const done = await settle(jobId, 2 * MINUTE)

    expect(done).toMatchObject({ status: 'unknown', result_code: 'E027' })
  })

  it('réponse 200 illisible puis UpdateDate changé sur un 2.39 (sans DeploymentStatus) → verifying, puis success', async () => {
    const { RedeployResponseUnreadableError } = await import('../../lib/portainerHttpError')
    // UpdateDate prouve le succès de Portainer (deploying → verifying) ; les conteneurs, celui du hissage.
    await stubStacks([webUpdated, cache])
    await stubPut({ throws: () => new RedeployResponseUnreadableError(STACK_ID) })
    await stubReadings(reading(1, null, UPDATE_DATE_BEFORE + 30))

    const done = await settle(await start())

    expect(done).toMatchObject({ status: 'success', portainer_mode: 'unknown' })
  })

  it('refus avant le PUT (beforePut jamais appelé) : error, aucun mode, rien relevé', async () => {
    await stubStacks([web, cache])
    await stubPut({ failsBeforePut: new Error('Unable to read stack 12 before redeploy - redeploy aborted, nothing was sent (see docs/errors.md#e018)') })

    const done = await settle(await start())

    expect(done).toMatchObject({ status: 'error', put_sent_at: null, portainer_mode: null })
    expect(done['error_message']).toContain('nothing was sent')
    expect(vi.mocked((await portainer()).readStackDeployStatus)).not.toHaveBeenCalled()
  })

  it.each([
    ['E018', 'Unable to read stack 12 from Portainer before redeploy - redeploy aborted, nothing was sent (see docs/errors.md#e018)'],
    ['E019', 'Stack 12 is deployed from Git - a file redeploy would detach it from its repository; redeploy aborted, nothing was sent (see docs/errors.md#e019)'],
  ])('refus avant le PUT (%s) : fin écrite par finishJob, code du refus dans le job et l\'historique, ligne de fin du §3.7', async (code, message) => {
    await stubStacks([web, cache])
    await stubPut({ failsBeforePut: new Error(message) })

    const jobId = await start()
    const done = await settle(jobId)
    await vi.advanceTimersByTimeAsync(1000)

    expect(done).toMatchObject({ status: 'error', result_code: code, error_message: message, put_sent_at: null })
    const { db } = await import('../../db/client')
    expect(await db.selectFrom('deploy_history').select(['status', 'result_code']).where('job_id', '=', jobId).execute()).toEqual([{ status: 'error', result_code: code }])
    const { logger } = await import('../../logger')
    expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({ jobId, result: 'error', code }), expect.stringContaining('Deploy job finished'))
    const { sendDeployNotification } = await import('../../services/ntfy')
    expect(sendDeployNotification).toHaveBeenCalledTimes(1)
  })

  it('rejet qui n\'est pas une Error (chaîne) avant le PUT : son texte devient le message du job, jamais undefined', async () => {
    await stubStacks([web, cache])
    await stubPut({ response: syncResponse })
    vi.mocked((await portainer()).getStackIdentity).mockRejectedValueOnce('identity read refused')

    const done = await settle(await start())

    expect(done).toMatchObject({ status: 'error', error_message: 'identity read refused' })
  })

  it('panne après l\'envoi du PUT (écriture du mode refusée) : unknown E027, jamais error', async () => {
    const { db } = await import('../../db/client')
    await sql.raw(`
      CREATE TRIGGER fail_portainer_mode BEFORE UPDATE OF portainer_mode ON deploy_jobs
      BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END
    `).execute(db)
    await stubStacks([webUpdated, cache])
    await stubPut({ response: syncResponse })

    const done = await settle(await start())

    expect(done).toMatchObject({ status: 'unknown', result_code: 'E027' })
    const { logger } = await import('../../logger')
    expect(logger.error).toHaveBeenCalledWith(expect.objectContaining({ err: expect.stringContaining('disk I/O error') }), 'Deploy job tracking crashed after the PUT was sent')
  })

  it('mode constaté différent du mode attendu pour la version (2.45.2 mais réponse synchrone) : WARN, la réponse du PUT décide', async () => {
    await stubStacks([webUpdated, cache])
    await stubPut({ response: syncResponse })

    const jobId = await start()
    const done = await settle(jobId)

    expect(done.status).toBe('success')
    const { logger } = await import('../../logger')
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ jobId, expectedMode: 'async', observedMode: 'sync', portainerVersion: '2.45.2' }),
      expect.stringContaining('differs from the one expected')
    )
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ jobId, actor: 'alice', expectedMode: 'async', services: 2, servicesToUpdate: 1 }),
      'Deploy job started'
    )
  })

  it('créneau : un job en deploying occupe son créneau (MAX_CONCURRENT_DEPLOYS_PER_ENV = 1), le suivant attend', async () => {
    mockEnv.MAX_CONCURRENT_DEPLOYS_PER_ENV = 1
    const p = await portainer()
    const asStack = (services: DiscoveredService[]) =>
      [{ name: 'app', environmentId: ENV_ID, portainerStackId: STACK_ID, isManaged: true, gitManaged: false, services }]
    vi.mocked(p.getStacksForEnvironment).mockResolvedValue(asStack([web, cache]))
    await stubPut({ response: asyncResponse(T0) })
    await stubReadings(reading(3, T0))

    const first = await start(STACK_ID)
    await vi.advanceTimersByTimeAsync(4000)
    expect((await job(first)).status).toBe('deploying')
    const second = await start(STACK_ID + 1)
    await vi.advanceTimersByTimeAsync(20_000)

    expect((await job(second)).status).toBe('queued')
    expect(vi.mocked(p.redeployStack)).toHaveBeenCalledTimes(1)

    await stubReadings(reading(1, T0))
    vi.mocked(p.getStacksForEnvironment).mockResolvedValue(asStack([webUpdated, cache]))
    expect((await settle(first)).status).toBe('success')
    await vi.advanceTimersByTimeAsync(10_000)
    expect(vi.mocked(p.redeployStack)).toHaveBeenCalledTimes(2)
  })
})

describe('processJob : phase verifying', () => {
  beforeAll(async () => {
    const { runMigrations } = await import('../../db/client')
    await runMigrations()
  })

  beforeEach(async () => {
    vi.clearAllMocks()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    vi.setSystemTime(new Date('2026-11-16T10:00:00.000Z'))
    mockEnv.MAX_CONCURRENT_DEPLOYS_PER_ENV = 2
    const p = await portainer()
    vi.mocked(p.getStackIdentity).mockResolvedValue({ name: 'app', environmentId: ENV_ID })
    vi.mocked(p.readStackDeployStatus).mockReset()
    vi.mocked(p.getStacksForEnvironment).mockReset()
    const { db } = await import('../../db/client')
    await sql`DROP TRIGGER IF EXISTS fail_portainer_mode`.execute(db)
    await sql`DROP TRIGGER IF EXISTS fail_service_outcome`.execute(db)
    await sql`DROP TRIGGER IF EXISTS temp.log_job_status`.execute(db)
    await db.deleteFrom('deploy_jobs').execute()
    await db.deleteFrom('deploy_history').execute()
    await db.deleteFrom('image_digest_cache').execute()
    await db.insertInto('image_digest_cache').values([
      { image_name: 'library/nginx:1.27', environment_id: ENV_ID, cache_stale: 0, remote_digest: 'sha256:web-manifest-new', remote_config_digest: 'sha256:web-img-new' },
      { image_name: 'library/redis:7', environment_id: ENV_ID, cache_stale: 0, remote_digest: 'sha256:cache-manifest', remote_config_digest: 'sha256:cache-img' },
    ]).execute()
    await stubPut({ response: syncResponse })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  async function staleOf(imageName: string): Promise<number> {
    const { db } = await import('../../db/client')
    return (await db.selectFrom('image_digest_cache').select('cache_stale').where('image_name', '=', imageName).executeTakeFirstOrThrow()).cache_stale
  }

  it('succès seulement après deux relevés running à 10 s d\'écart (D1) ; l\'API expose verifying tel quel', async () => {
    await stubStacks([webUpdated, cache])

    const jobId = await start()
    await vi.advanceTimersByTimeAsync(6000)

    expect((await job(jobId)).status).toBe('verifying')
    const { getJobStatus } = await import('../../services/deployQueue')
    expect((await getJobStatus(jobId))?.status).toBe('verifying')
    const { sendDeployNotification } = await import('../../services/ntfy')
    expect(sendDeployNotification).not.toHaveBeenCalled()
    expect(await history(jobId)).toBeUndefined()

    const done = await settle(jobId)
    expect(done).toMatchObject({ status: 'success', result_code: null })
    expect(await history(jobId)).toMatchObject({ status: 'success', image_before: 'sha256:web-manifest-old', image_after: 'sha256:web-manifest-new' })
  })

  it('résultat par service : web mis à jour (updated), cache inchangé (not_recreated)', async () => {
    await stubStacks([webUpdated, cache])

    const jobId = await start()
    await settle(jobId)

    const { db } = await import('../../db/client')
    expect(await db.selectFrom('deploy_job_services').select(['container_name', 'container_id_after', 'image_id_after', 'outcome']).where('job_id', '=', jobId).orderBy('container_name').execute()).toEqual([
      { container_name: 'app-cache-1', container_id_after: 'c-cache-old', image_id_after: 'sha256:cache-img', outcome: 'not_recreated' },
      { container_name: 'app-web-1', container_id_after: 'c-web-new', image_id_after: 'sha256:web-img-new', outcome: 'updated' },
    ])
  })

  it('fin du job en une transaction : panne en écrivant le résultat par service → jamais un success écrit puis remplacé, un seul historique, une seule notification', async () => {
    const { db } = await import('../../db/client')
    // Journal des statuts validés du job (déclencheur temporaire) : une écriture annulée par la transaction n'y reste pas.
    await sql`CREATE TEMP TABLE IF NOT EXISTS status_log (job_id TEXT, status TEXT)`.execute(db)
    await sql`DELETE FROM status_log`.execute(db)
    await sql.raw(`
      CREATE TEMP TRIGGER log_job_status AFTER UPDATE OF status ON deploy_jobs
      BEGIN INSERT INTO status_log VALUES (NEW.id, NEW.status); END
    `).execute(db)
    await sql.raw(`
      CREATE TRIGGER fail_service_outcome BEFORE UPDATE OF outcome ON deploy_job_services
      BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END
    `).execute(db)
    await stubStacks([webUpdated, cache])

    const jobId = await start()
    const done = await settle(jobId)
    await vi.advanceTimersByTimeAsync(1000)

    const statuses = (await sql<{ status: string }>`SELECT status FROM status_log WHERE job_id = ${jobId}`.execute(db)).rows.map(r => r.status)
    expect(statuses).not.toContain('success')
    expect(done).toMatchObject({ status: 'unknown', result_code: 'E027' })
    const rows = await db.selectFrom('deploy_history').select(['status', 'result_code']).where('job_id', '=', jobId).execute()
    expect(rows).toEqual([{ status: 'unknown', result_code: 'E027' }])
    const { sendDeployNotification } = await import('../../services/ntfy')
    expect(sendDeployNotification).toHaveBeenCalledTimes(1)
    expect(sendDeployNotification).toHaveBeenCalledWith({ stackName: 'app', status: 'unknown' })
  })

  it('conteneur mis à jour arrêté (exited) → error E028, historique et notification d\'échec, image remise en revérification', async () => {
    await stubStacks([{ ...webUpdated, state: 'exited' }, cache])

    const jobId = await start()
    const done = await settle(jobId)

    expect(done).toMatchObject({ status: 'error', result_code: 'E028' })
    expect(done['error_message']).toContain('docs/errors.md#e028')
    expect(await history(jobId)).toMatchObject({ status: 'error', result_code: 'E028' })
    const { sendDeployNotification } = await import('../../services/ntfy')
    expect(sendDeployNotification).toHaveBeenCalledWith({ stackName: 'app', status: 'error' })
    await vi.waitFor(async () => { expect(await staleOf('library/nginx:1.27')).toBe(1) })
    expect(await staleOf('library/redis:7')).toBe(0)
  })

  it('conteneur mis à jour restarting sur deux relevés → error E028', async () => {
    await stubStacks([{ ...webUpdated, state: 'restarting' }, cache])

    const done = await settle(await start())

    expect(done).toMatchObject({ status: 'error', result_code: 'E028' })
  })

  it('service attendu jamais relevé sur la nouvelle image : verifying jusqu\'à DEPLOY_TIMEOUT_SECONDS, puis unknown E009, image remise en revérification', async () => {
    await stubStacks([web, cache])

    const jobId = await start()
    await vi.advanceTimersByTimeAsync(170_000)
    expect((await job(jobId)).status).toBe('verifying')

    const done = await settle(jobId, 30_000)

    expect(done).toMatchObject({ status: 'unknown', result_code: 'E009' })
    expect(await history(jobId)).toMatchObject({ status: 'unknown', result_code: 'E009' })
    const { sendDeployNotification } = await import('../../services/ntfy')
    expect(sendDeployNotification).toHaveBeenCalledWith({ stackName: 'app', status: 'unknown' })
    await vi.waitFor(async () => { expect(await staleOf('library/nginx:1.27')).toBe(1) })
  })

  // Image republiée entre le sondage et le hissage : le conteneur recréé tourne sur une autre image que l'attendue, dans
  // sa famille de digest. containerd : descripteur d'un autre manifeste ; overlay2 (sans descripteur) : autre ImageID.
  it.each<[string, DiscoveredService[], DiscoveredService[]]>([
    ['containerd image store (descripteur d\'un autre manifeste)', [web, cache], [{ ...webUpdated, imageId: 'sha256:web-index-republished', digest: 'sha256:web-manifest-republished' }, cache]],
    ['overlay2 (ImageID différent de remote_config_digest)', [{ ...web, digest: null }, { ...cache, digest: null }], [{ ...webUpdated, imageId: 'sha256:web-img-republished', digest: null }, { ...cache, digest: null }]],
  ])('image republiée, %s : pas une preuve → unknown E009', async (_label, before, after) => {
    const p = await portainer()
    const asStack = (services: DiscoveredService[]) =>
      [{ name: 'app', environmentId: ENV_ID, portainerStackId: STACK_ID, isManaged: true, gitManaged: false, services }]
    vi.mocked(p.getStacksForEnvironment).mockResolvedValueOnce(asStack(before)).mockResolvedValue(asStack(after))

    const jobId = await start()
    const done = await settle(jobId)

    expect(done).toMatchObject({ status: 'unknown', result_code: 'E009' })
    // Recréé, mais pas sur l'image attendue : recreated, jamais updated.
    const { db } = await import('../../db/client')
    expect(await db.selectFrom('deploy_job_services').select('outcome').where('job_id', '=', jobId).where('container_name', '=', 'app-web-1').executeTakeFirstOrThrow())
      .toEqual({ outcome: 'recreated' })
  })

  it('instantané vide (stack absente du relevé d\'avant le PUT) : Portainer a réussi, mais aucun conteneur à prouver → unknown E009, jamais success', async () => {
    const p = await portainer()
    vi.mocked(p.getStacksForEnvironment).mockResolvedValue([])

    const jobId = await start()
    const done = await settle(jobId)

    expect(done).toMatchObject({ status: 'unknown', result_code: 'E009' })
    const { db } = await import('../../db/client')
    expect(await db.selectFrom('deploy_job_services').selectAll().where('job_id', '=', jobId).execute()).toEqual([])
    expect(await history(jobId)).toMatchObject({ status: 'unknown', result_code: 'E009' })
  })

  it('aucun service attendu (aucune mise à jour connue) : success dès le premier relevé, cache inchangé', async () => {
    const { db } = await import('../../db/client')
    await db.updateTable('image_digest_cache').set({ remote_digest: 'sha256:web-manifest-old', remote_config_digest: 'sha256:web-img-old' }).where('image_name', '=', 'library/nginx:1.27').execute()
    await stubStacks([web, cache])

    const jobId = await start()
    await vi.advanceTimersByTimeAsync(1000)

    expect((await job(jobId)).status).toBe('success')
    expect(await staleOf('library/nginx:1.27')).toBe(0)
  })
})
