import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest'
import { randomUUID } from 'node:crypto'
import type { DiscoveredService, StackDeployStatus } from '../../services/portainer'

// Reprise au démarrage (conception B, §3.5, étape 4) : initDeployQueue interrompt ce qui n'est pas parti, reprend
// l'observation de ce qui l'est (instantané persisté, T0, échéances recalculées), envoie la notification restée en
// attente, et toute fin passe par finishJob (historique et notification une fois). Vraie base SQLite en mémoire,
// Portainer simulé, horloge simulée.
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
const NOW = new Date('2026-11-16T10:00:00.000Z').getTime()

const web: DiscoveredService = {
  containerId: 'c-web-old', containerName: 'app-web-1', image: 'nginx:1.27', imageId: 'sha256:web-img-old',
  digest: 'sha256:web-manifest-old', state: 'running', composeService: 'web',
}
const cache: DiscoveredService = {
  containerId: 'c-cache-old', containerName: 'app-cache-1', image: 'redis:7', imageId: 'sha256:cache-img',
  digest: 'sha256:cache-manifest', state: 'running', composeService: 'cache',
}
const webUpdated: DiscoveredService = { ...web, containerId: 'c-web-new', imageId: 'sha256:web-img-new', digest: 'sha256:web-manifest-new' }
// Hôte en containerd image store, image multi-architecture : l'ImageID du conteneur recréé est le digest de l'index,
// ni le manifeste de la plateforme (son ImageManifestDescriptor) ni la configuration.
const webUpdatedContainerd: DiscoveredService = { ...web, containerId: 'c-web-new', imageId: 'sha256:web-index-new', digest: 'sha256:web-manifest-new' }

type Status = 'queued' | 'running' | 'deploying' | 'verifying' | 'success' | 'error' | 'unknown' | 'interrupted'

interface JobFixture {
  status: Status
  putSentAgoMs?: number | null
  mode?: 'sync' | 'async' | 'unknown' | null
  t0?: number | null
  verifyingAgoMs?: number | null
  notified?: boolean
  // Instantané de web pris avec un ImageManifestDescriptor (famille du manifeste, containerd image store).
  manifestFamily?: boolean
}

// Job tel que le processus précédent l'a laissé, avec l'instantané de web (attendu) et de cache (à jour).
async function persistedJob(fixture: JobFixture): Promise<string> {
  const { db } = await import('../../db/client')
  const id = randomUUID()
  const terminal = ['success', 'error', 'unknown', 'interrupted'].includes(fixture.status)
  const iso = (agoMs: number | null | undefined) => (agoMs === null || agoMs === undefined ? null : new Date(Date.now() - agoMs).toISOString())
  await db.insertInto('deploy_jobs').values({
    id,
    stack_id: STACK_ID,
    stack_name: 'app',
    environment_id: ENV_ID,
    status: fixture.status,
    digest_before: fixture.putSentAgoMs === undefined || fixture.putSentAgoMs === null ? null : 'sha256:web-manifest-old',
    error_message: null,
    started_at: new Date(Date.now() - 30 * MINUTE).toISOString(),
    finished_at: terminal ? new Date().toISOString() : null,
    actor: 'alice',
    put_sent_at: iso(fixture.putSentAgoMs),
    update_date_before: fixture.putSentAgoMs === undefined || fixture.putSentAgoMs === null ? null : UPDATE_DATE_BEFORE,
    portainer_mode: fixture.mode ?? null,
    portainer_deploy_t0: fixture.t0 ?? null,
    verifying_since: iso(fixture.verifyingAgoMs),
    notified_at: fixture.notified === true ? new Date().toISOString() : null,
  }).execute()
  if (fixture.putSentAgoMs !== undefined && fixture.putSentAgoMs !== null) {
    await db.insertInto('deploy_job_services').values([
      {
        job_id: id, container_name: 'app-web-1', compose_service: 'web', container_id_before: 'c-web-old', image_id_before: 'sha256:web-img-old', expects_change: 1, expected_image_id: 'sha256:web-img-new',
        ...(fixture.manifestFamily === true ? { expected_manifest_digest: 'sha256:web-manifest-new' } : {}),
      },
      { job_id: id, container_name: 'app-cache-1', compose_service: 'cache', container_id_before: 'c-cache-old', image_id_before: 'sha256:cache-img', expects_change: 0, expected_image_id: 'sha256:cache-img' },
    ]).execute()
  }
  return id
}

async function portainer(): Promise<typeof import('../../services/portainer')> {
  return import('../../services/portainer')
}

async function stubContainers(services: DiscoveredService[]): Promise<void> {
  vi.mocked((await portainer()).getStacksForEnvironment).mockResolvedValue([
    { name: 'app', environmentId: ENV_ID, portainerStackId: STACK_ID, isManaged: true, gitManaged: false, services },
  ])
}

async function stubStatus(reading: StackDeployStatus | Error): Promise<void> {
  const mock = vi.mocked((await portainer()).readStackDeployStatus)
  if (reading instanceof Error) mock.mockRejectedValue(reading)
  else mock.mockResolvedValue(reading)
}

const statusReading = (status: number | null, t0: number | null, updateDate: number | null = UPDATE_DATE_BEFORE): StackDeployStatus =>
  ({ status, deploymentStatus: t0 === null ? [] : [{ status: status ?? 0, time: t0 }], updateDate })

type JobRow = Record<string, unknown> & { status: string }

async function job(jobId: string): Promise<JobRow> {
  const { db } = await import('../../db/client')
  return db.selectFrom('deploy_jobs').selectAll().where('id', '=', jobId).executeTakeFirstOrThrow()
}

async function historyOf(jobId: string): Promise<Record<string, unknown>[]> {
  const { db } = await import('../../db/client')
  return db.selectFrom('deploy_history').select(['status', 'result_code', 'environment', 'actor', 'image_before']).where('job_id', '=', jobId).execute()
}

// Fait avancer l'horloge simulée jusqu'à un statut terminal et la notification réservée.
async function settle(jobId: string, maxMs = 25 * MINUTE, stepMs = 1000): Promise<JobRow> {
  for (let elapsed = 0; elapsed <= maxMs; elapsed += stepMs) {
    const row = await job(jobId)
    if (['success', 'error', 'unknown', 'interrupted'].includes(row.status) && row['notified_at'] !== null) return row
    await vi.advanceTimersByTimeAsync(stepMs)
  }
  throw new Error(`job ${jobId} not finished after ${maxMs.toString()} ms: ${(await job(jobId)).status}`)
}

async function restart(): Promise<void> {
  const { initDeployQueue } = await import('../../services/deployQueue')
  await initDeployQueue()
}

async function notifications(): Promise<unknown[][]> {
  const { sendDeployNotification } = await import('../../services/ntfy')
  return vi.mocked(sendDeployNotification).mock.calls
}

describe('initDeployQueue : reprise au démarrage', () => {
  beforeAll(async () => {
    const { runMigrations } = await import('../../db/client')
    await runMigrations()
  })

  beforeEach(async () => {
    vi.clearAllMocks()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    vi.setSystemTime(NOW)
    const p = await portainer()
    vi.mocked(p.readStackDeployStatus).mockReset()
    vi.mocked(p.getStacksForEnvironment).mockReset()
    vi.mocked(p.getEnvironments).mockResolvedValue([{ id: ENV_ID, name: 'host-a' }])
    const { db } = await import('../../db/client')
    await db.deleteFrom('deploy_jobs').execute()
    await db.deleteFrom('deploy_history').execute()
    await db.deleteFrom('image_digest_cache').execute()
    await db.insertInto('image_digest_cache').values([
      { image_name: 'library/nginx:1.27', environment_id: ENV_ID, cache_stale: 0, remote_digest: 'sha256:web-manifest-new', remote_config_digest: 'sha256:web-img-new' },
      { image_name: 'library/redis:7', environment_id: ENV_ID, cache_stale: 0, remote_digest: 'sha256:cache-manifest', remote_config_digest: 'sha256:cache-img' },
    ]).execute()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  describe('rien n\'est parti vers Portainer → interrupted', () => {
    it.each([
      ['queued', { status: 'queued' }],
      ['running sans put_sent_at', { status: 'running' }],
    ] as const)('%s : interrupted, historique et notification « interrompu » une fois, aucun appel à Portainer hors nom d\'environnement', async (_label, fixture) => {
      const jobId = await persistedJob(fixture)

      await restart()
      const done = await settle(jobId)

      expect(done).toMatchObject({ status: 'interrupted', result_code: null })
      expect(done['error_message']).toContain('nothing was changed')
      expect(await historyOf(jobId)).toEqual([{ status: 'interrupted', result_code: null, environment: 'host-a', actor: 'alice', image_before: null }])
      expect(await notifications()).toEqual([[{ stackName: 'app', status: 'interrupted' }]])
      const p = await portainer()
      expect(p.readStackDeployStatus).not.toHaveBeenCalled()
      expect(p.redeployStack).not.toHaveBeenCalled()
    })
  })

  describe('PUT parti → reprise de l\'observation', () => {
    it('auto-hissage sur 2.41+ : deploying asynchrone avec T0, Status 1 et T0 relus → verifying → success, notification par le nouveau processus', async () => {
      const jobId = await persistedJob({ status: 'deploying', putSentAgoMs: 40_000, mode: 'async', t0: T0 })
      await stubStatus(statusReading(1, T0))
      await stubContainers([webUpdated, cache])

      await restart()
      const done = await settle(jobId)

      expect(done).toMatchObject({ status: 'success', result_code: null, portainer_mode: 'async', portainer_deploy_t0: T0 })
      expect(typeof done['verifying_since']).toBe('string')
      expect(await historyOf(jobId)).toEqual([{ status: 'success', result_code: null, environment: 'host-a', actor: 'alice', image_before: 'sha256:web-manifest-old' }])
      expect(await notifications()).toEqual([[{ stackName: 'app', status: 'success' }]])
    })

    it('auto-hissage sur 2.39 : processus tué pendant le PUT (running avec put_sent_at), UpdateDate changé + conteneurs → success', async () => {
      const jobId = await persistedJob({ status: 'running', putSentAgoMs: 60_000, mode: null })
      await stubStatus(statusReading(1, null, UPDATE_DATE_BEFORE + 42))
      await stubContainers([webUpdated, cache])

      await restart()
      const done = await settle(jobId)

      expect(done).toMatchObject({ status: 'success', portainer_mode: 'unknown' })
      expect(await notifications()).toEqual([[{ stackName: 'app', status: 'success' }]])
    })

    it('2.39, Portainer en échec pendant le redémarrage : aucune preuve, jamais un faux succès → unknown E027 à l\'échéance (20 min après put_sent_at)', async () => {
      const jobId = await persistedJob({ status: 'running', putSentAgoMs: 60_000, mode: null })
      await stubStatus(statusReading(1, null, UPDATE_DATE_BEFORE))
      await stubContainers([web, cache])

      await restart()
      await vi.advanceTimersByTimeAsync(18 * MINUTE)
      expect((await job(jobId)).status).toBe('deploying')
      const done = await settle(jobId)

      expect(done).toMatchObject({ status: 'unknown', result_code: 'E027' })
      expect(Date.now() - NOW).toBeGreaterThanOrEqual(19 * MINUTE)
      expect(await historyOf(jobId)).toHaveLength(1)
      expect(await notifications()).toEqual([[{ stackName: 'app', status: 'unknown' }]])
    })

    it('échéance de deploying déjà passée, aucune preuve : une seule évaluation (un relevé), puis unknown E027 aussitôt', async () => {
      const jobId = await persistedJob({ status: 'deploying', putSentAgoMs: 30 * MINUTE, mode: 'async', t0: T0 })
      await stubStatus(statusReading(3, T0))
      await stubContainers([web, cache])

      await restart()
      const done = await settle(jobId, 5000)

      expect(done).toMatchObject({ status: 'unknown', result_code: 'E027' })
      expect(vi.mocked((await portainer()).readStackDeployStatus)).toHaveBeenCalledTimes(1)
    })

    it('échéance de deploying déjà passée, preuve acquise au relevé : verifying, puis success', async () => {
      const jobId = await persistedJob({ status: 'deploying', putSentAgoMs: 30 * MINUTE, mode: 'async', t0: T0 })
      await stubStatus(statusReading(1, T0))
      await stubContainers([webUpdated, cache])

      await restart()
      const done = await settle(jobId)

      expect(done.status).toBe('success')
    })

    it('verifying dans son délai : reprise avec verifying_since d\'origine, deux relevés à 10 s d\'écart → success, sans relire le statut de la stack', async () => {
      const jobId = await persistedJob({ status: 'verifying', putSentAgoMs: 60_000, mode: 'sync', verifyingAgoMs: 30_000 })
      await stubContainers([webUpdated, cache])

      await restart()
      const done = await settle(jobId)

      expect(done.status).toBe('success')
      expect(vi.mocked((await portainer()).readStackDeployStatus)).not.toHaveBeenCalled()
      const { db } = await import('../../db/client')
      expect(await db.selectFrom('deploy_job_services').select(['container_name', 'outcome']).where('job_id', '=', jobId).orderBy('container_name').execute())
        .toEqual([{ container_name: 'app-cache-1', outcome: 'not_recreated' }, { container_name: 'app-web-1', outcome: 'updated' }])
    })

    it('verifying après son échéance, conteneur confirmé : une évaluation sur deux relevés à 10 s d\'écart (D1) → success', async () => {
      const jobId = await persistedJob({ status: 'verifying', putSentAgoMs: 30 * MINUTE, mode: 'sync', verifyingAgoMs: 20 * MINUTE })
      await stubContainers([webUpdated, cache])

      await restart()
      const done = await settle(jobId)

      expect(done.status).toBe('success')
      expect(Date.now() - NOW).toBeLessThan(20_000)
    })

    it('verifying après son échéance, image attendue jamais observée : unknown E009, image remise en revérification, jamais success', async () => {
      const jobId = await persistedJob({ status: 'verifying', putSentAgoMs: 30 * MINUTE, mode: 'sync', verifyingAgoMs: 20 * MINUTE })
      await stubContainers([web, cache])

      await restart()
      const done = await settle(jobId)

      expect(done).toMatchObject({ status: 'unknown', result_code: 'E009' })
      expect(Date.now() - NOW).toBeLessThan(20_000)
      const { db } = await import('../../db/client')
      await vi.waitFor(async () => {
        expect((await db.selectFrom('image_digest_cache').select('cache_stale').where('image_name', '=', 'library/nginx:1.27').executeTakeFirstOrThrow()).cache_stale).toBe(1)
      })
      expect(await notifications()).toEqual([[{ stackName: 'app', status: 'unknown' }]])
    })

    // La famille de l'attendu survit au redémarrage (expected_manifest_digest, migration 0025) : relue de la base, elle
    // confirme le conteneur recréé par son descripteur, quel que soit son ImageID.
    it('containerd, image multi-arch : verifying repris, descripteur = remote_digest, ImageID = index → success, outcome updated', async () => {
      const jobId = await persistedJob({ status: 'verifying', putSentAgoMs: 60_000, mode: 'async', t0: T0, verifyingAgoMs: 30_000, manifestFamily: true })
      await stubContainers([webUpdatedContainerd, cache])

      await restart()
      const done = await settle(jobId)

      expect(done).toMatchObject({ status: 'success', result_code: null })
      const { db } = await import('../../db/client')
      expect(await db.selectFrom('deploy_job_services').select(['container_name', 'image_id_after', 'outcome']).where('job_id', '=', jobId).orderBy('container_name').execute())
        .toEqual([
          { container_name: 'app-cache-1', image_id_after: 'sha256:cache-img', outcome: 'not_recreated' },
          { container_name: 'app-web-1', image_id_after: 'sha256:web-index-new', outcome: 'updated' },
        ])
    })

    it('containerd : descripteur présent avant le PUT, absent après → pas une preuve, unknown E009 à l\'échéance, outcome recreated', async () => {
      const jobId = await persistedJob({ status: 'verifying', putSentAgoMs: 60_000, mode: 'async', t0: T0, verifyingAgoMs: 30_000, manifestFamily: true })
      await stubContainers([{ ...webUpdatedContainerd, digest: null }, cache])

      await restart()
      const done = await settle(jobId)

      expect(done).toMatchObject({ status: 'unknown', result_code: 'E009' })
      const { db } = await import('../../db/client')
      expect((await db.selectFrom('deploy_job_services').select('outcome').where('job_id', '=', jobId).where('container_name', '=', 'app-web-1').executeTakeFirstOrThrow()).outcome)
        .toBe('recreated')
    })

    it('Portainer illisible pendant toute la reprise : unknown à l\'échéance, jamais success, le démarrage n\'attend pas', async () => {
      const jobId = await persistedJob({ status: 'deploying', putSentAgoMs: 60_000, mode: 'async', t0: T0 })
      await stubStatus(new Error('PORTAINER_HTTP_ERROR_502'))
      vi.mocked((await portainer()).getStacksForEnvironment).mockRejectedValue(new Error('PORTAINER_HTTP_ERROR_502'))

      await restart()
      expect((await job(jobId)).status).toBe('deploying')
      const done = await settle(jobId)

      expect(done).toMatchObject({ status: 'unknown', result_code: 'E027' })
    })
  })

  describe('notification unique (notified_at)', () => {
    it('job terminal sans notified_at (arrêt entre la fin et la notification) : notification envoyée une fois, historique non répété', async () => {
      const jobId = await persistedJob({ status: 'success', putSentAgoMs: 60_000, mode: 'sync' })

      await restart()
      await vi.waitFor(async () => {
        expect((await job(jobId))['notified_at']).not.toBeNull()
      })

      expect(await notifications()).toEqual([[{ stackName: 'app', status: 'success' }]])
      expect(await historyOf(jobId)).toEqual([])
      expect((await job(jobId)).status).toBe('success')
    })

    it('deux reprises qui voient le même job avant la notification : la réservation en base n\'en laisse partir qu\'une', async () => {
      const jobId = await persistedJob({ status: 'unknown', putSentAgoMs: 60_000, mode: 'sync' })

      await Promise.all([restart(), restart()])
      await vi.waitFor(async () => {
        expect((await job(jobId))['notified_at']).not.toBeNull()
      })
      await vi.advanceTimersByTimeAsync(1000)

      expect(await notifications()).toEqual([[{ stackName: 'app', status: 'unknown' }]])
    })

    it('job terminal déjà notifié : rien n\'est renvoyé', async () => {
      await persistedJob({ status: 'error', putSentAgoMs: 60_000, mode: 'sync', notified: true })

      await restart()
      await vi.advanceTimersByTimeAsync(1000)

      expect(await notifications()).toEqual([])
    })

    it('deux redémarrages de suite après une reprise : la notification n\'est jamais renvoyée', async () => {
      const jobId = await persistedJob({ status: 'deploying', putSentAgoMs: 40_000, mode: 'async', t0: T0 })
      await stubStatus(statusReading(1, T0))
      await stubContainers([webUpdated, cache])

      await restart()
      await settle(jobId)
      await restart()
      await vi.advanceTimersByTimeAsync(5000)

      expect(await notifications()).toHaveLength(1)
      expect(await historyOf(jobId)).toHaveLength(1)
    })

    it('job lancé par ce processus : notified_at écrit à la fin, un redémarrage ensuite ne renvoie rien', async () => {
      const p = await portainer()
      vi.mocked(p.getStackIdentity).mockResolvedValue({ name: 'app', environmentId: ENV_ID })
      vi.mocked(p.getStacksForEnvironment)
        .mockResolvedValueOnce([{ name: 'app', environmentId: ENV_ID, portainerStackId: STACK_ID, isManaged: true, gitManaged: false, services: [web, cache] }])
      await stubContainers([webUpdated, cache])
      vi.mocked(p.redeployStack).mockImplementation(async (_stackId, _environmentId, hooks = {}) => {
        await hooks.beforePut?.({ updateDateBefore: UPDATE_DATE_BEFORE })
        return { updateDateBefore: UPDATE_DATE_BEFORE, response: { status: 1, deploymentStatus: [] } }
      })
      const { enqueueRedeploy } = await import('../../services/deployQueue')
      const { jobId } = await enqueueRedeploy(STACK_ID, 'app', ENV_ID, 'alice')

      const done = await settle(jobId)
      expect(done.status).toBe('success')
      expect(done['digest_before']).toBe('sha256:web-manifest-old')
      await restart()
      await vi.advanceTimersByTimeAsync(5000)

      expect(await notifications()).toHaveLength(1)
    })
  })

  it('aucun job ne reste actif une fois la reprise terminée ; la stack accepte un nouveau hissage', async () => {
    const ids = [
      await persistedJob({ status: 'queued' }),
    ]
    const { db } = await import('../../db/client')
    await db.updateTable('deploy_jobs').set({ stack_id: 99 }).where('id', '=', ids[0] ?? '').execute()
    ids.push(await persistedJob({ status: 'verifying', putSentAgoMs: 30 * MINUTE, mode: 'sync', verifyingAgoMs: 20 * MINUTE }))
    await stubContainers([web, cache])

    await restart()
    for (const id of ids) await settle(id)

    const { getActiveDeployStackIds } = await import('../../services/deployQueue')
    expect((await getActiveDeployStackIds(ENV_ID)).size).toBe(0)
    const statuses = (await db.selectFrom('deploy_jobs').select('status').execute()).map(r => r.status).sort()
    expect(statuses).toEqual(['interrupted', 'unknown'])
  })
})
