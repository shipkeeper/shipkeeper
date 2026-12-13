import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest'
import type { DiscoveredService, RedeployHooks } from '../../services/portainer'

// Vraie base SQLite en mémoire, migrations appliquées : ce qui est prouvé, c'est ce qui est validé en base au
// moment où le PUT partirait (conception B, §3.5 : put_sent_at, update_date_before et l'instantané, en une
// transaction, avant l'envoi). Le PUT est simulé par redeployStack, qui appelle le crochet comme le vrai.
vi.mock('../../config/env', () => ({
  env: { DB_PATH: ':memory:', MAX_CONCURRENT_DEPLOYS_PER_ENV: 2, DEPLOY_TIMEOUT_SECONDS: 0, excludedStacks: [] },
}))

vi.mock('../../logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn(), debug: vi.fn() },
}))

vi.mock('../../services/portainer', () => ({
  getStacksForEnvironment: vi.fn(),
  getStackIdentity: vi.fn(),
  getEnvironments: vi.fn().mockResolvedValue([{ id: 1, name: 'host-a' }]),
  getEnvironmentPlatform: vi.fn().mockResolvedValue({ architecture: 'amd64', os: 'linux' }),
  redeployStack: vi.fn(),
  getImageInspection: vi.fn(),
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
  getPortainerStatus: vi.fn().mockReturnValue({ status: 'ok', version: '2.39.4', checkedAt: '2026-11-16T00:00:00.000Z' }),
}))
vi.mock('../../services/localBuild', () => ({ assertNoLocalBuild: vi.fn().mockResolvedValue(undefined) }))

const ENV_ID = 1
const STACK_ID = 12
const UPDATE_DATE_BEFORE = 1_763_000_000

const web: DiscoveredService = {
  containerId: 'c-web-old', containerName: 'app-web-1', image: 'nginx:1.27', imageId: 'sha256:web-img-old',
  digest: 'sha256:web-manifest-old', state: 'running', composeService: 'web',
}
const cache: DiscoveredService = {
  containerId: 'c-cache-old', containerName: 'app-cache-1', image: 'redis:7', imageId: 'sha256:cache-img',
  digest: 'sha256:cache-manifest', state: 'running', composeService: 'cache',
}

// État de la base au moment où le PUT simulé « part » : après le crochet, avant tout le reste.
interface AtPut {
  job: Record<string, unknown>
  services: Record<string, unknown>[]
}

async function stubPortainer(services: DiscoveredService[]): Promise<{ atPut: AtPut[]; putSent: () => boolean }> {
  const { db } = await import('../../db/client')
  const portainer = await import('../../services/portainer')
  vi.mocked(portainer.getStackIdentity).mockResolvedValue({ name: 'app', environmentId: ENV_ID })
  vi.mocked(portainer.getStacksForEnvironment).mockResolvedValue([
    { name: 'app', environmentId: ENV_ID, portainerStackId: STACK_ID, isManaged: true, gitManaged: false, services },
  ])
  const atPut: AtPut[] = []
  let sent = false
  vi.mocked(portainer.redeployStack).mockImplementation(async (_stackId: number, _environmentId: number, hooks: RedeployHooks = {}) => {
    await hooks.beforePut?.({ updateDateBefore: UPDATE_DATE_BEFORE })
    sent = true
    atPut.push({
      job: await db.selectFrom('deploy_jobs').selectAll().executeTakeFirstOrThrow(),
      services: await db.selectFrom('deploy_job_services').selectAll().orderBy('container_name').execute(),
    })
    return { updateDateBefore: UPDATE_DATE_BEFORE, response: { status: 1, deploymentStatus: [] } }
  })
  return { atPut, putSent: () => sent }
}

async function runJob(): Promise<Record<string, unknown>> {
  const { db } = await import('../../db/client')
  const { enqueueRedeploy } = await import('../../services/deployQueue')
  const { jobId } = await enqueueRedeploy(STACK_ID, 'app', ENV_ID, 'alice')
  return vi.waitFor(async () => {
    const job = await db.selectFrom('deploy_jobs').selectAll().where('id', '=', jobId).executeTakeFirstOrThrow()
    expect(['success', 'error', 'unknown']).toContain(job.status)
    return job
  }, { timeout: 5000, interval: 20 })
}

describe('processJob : put_sent_at, update_date_before et instantané validés avant le PUT', () => {
  beforeAll(async () => {
    const { runMigrations } = await import('../../db/client')
    await runMigrations()
  })

  beforeEach(async () => {
    vi.clearAllMocks()
    const { db } = await import('../../db/client')
    await db.deleteFrom('deploy_jobs').execute()
    await db.deleteFrom('image_digest_cache').execute()
    // web : mise à jour connue (manifeste distant différent) ; cache : à jour.
    await db.insertInto('image_digest_cache').values([
      { image_name: 'library/nginx:1.27', environment_id: ENV_ID, cache_stale: 0, remote_digest: 'sha256:web-manifest-new', remote_config_digest: 'sha256:web-img-new' },
      { image_name: 'library/redis:7', environment_id: ENV_ID, cache_stale: 0, remote_digest: 'sha256:cache-manifest', remote_config_digest: 'sha256:cache-img' },
    ]).execute()
  })

  it('au moment du PUT : actor, put_sent_at, update_date_before et un instantané par service sont déjà en base', async () => {
    const { atPut } = await stubPortainer([web, cache])
    const before = new Date().toISOString()

    const job = await runJob()

    // web, attendu, n'est jamais relevé sur la nouvelle image (DEPLOY_TIMEOUT_SECONDS 0) : unknown E009.
    expect(job).toMatchObject({ status: 'unknown', result_code: 'E009' })
    expect(atPut).toHaveLength(1)
    const [{ job: jobAtPut, services }] = atPut
    expect(jobAtPut).toMatchObject({ status: 'running', actor: 'alice', update_date_before: UPDATE_DATE_BEFORE })
    expect(typeof jobAtPut.put_sent_at).toBe('string')
    expect(jobAtPut.put_sent_at as string >= before).toBe(true)
    expect(services).toEqual([
      {
        job_id: jobAtPut.id, container_name: 'app-cache-1', compose_service: 'cache', container_id_before: 'c-cache-old',
        image_id_before: 'sha256:cache-img', expects_change: 0, expected_image_id: 'sha256:cache-img', expected_manifest_digest: 'sha256:cache-manifest',
        container_id_after: null, image_id_after: null, outcome: 'pending',
      },
      {
        job_id: jobAtPut.id, container_name: 'app-web-1', compose_service: 'web', container_id_before: 'c-web-old',
        image_id_before: 'sha256:web-img-old', expects_change: 1, expected_image_id: 'sha256:web-img-new', expected_manifest_digest: 'sha256:web-manifest-new',
        container_id_after: null, image_id_after: null, outcome: 'pending',
      },
    ])
  })

  it('stack sans conteneur relevé : put_sent_at écrit, aucun instantané, le PUT part ; rien à prouver → unknown E009', async () => {
    const { atPut, putSent } = await stubPortainer([])

    const job = await runJob()

    expect(putSent()).toBe(true)
    expect(job).toMatchObject({ status: 'unknown', result_code: 'E009' })
    expect(atPut[0]?.services).toEqual([])
    expect(typeof atPut[0]?.job.put_sent_at).toBe('string')
  })

  it('écriture de l\'instantané en échec : transaction annulée (put_sent_at non écrit), aucun PUT, job en error', async () => {
    // Deux conteneurs du même nom : la clé primaire (job_id, container_name) refuse le second.
    const { putSent } = await stubPortainer([web, { ...web, containerId: 'c-web-twin' }])

    const job = await runJob()

    expect(putSent()).toBe(false)
    expect(job).toMatchObject({ status: 'error', put_sent_at: null, update_date_before: null })
    const { db } = await import('../../db/client')
    expect(await db.selectFrom('deploy_job_services').selectAll().execute()).toEqual([])
  })

  it('T4 : avant le PUT, la référence de retour arrière du seul service à mettre à jour est journalisée', async () => {
    const portainer = await import('../../services/portainer')
    const { logger } = await import('../../logger')
    const OLD = `sha256:${'d'.repeat(64)}`
    vi.mocked(portainer.getImageInspection).mockResolvedValue({ repoDigests: [`nginx@${OLD}`] })
    await stubPortainer([web, cache])

    await runJob()

    // cache est à jour : pas d'inspection pour lui.
    expect(vi.mocked(portainer.getImageInspection).mock.calls.map(c => [c[0], c[1]])).toEqual([[ENV_ID, 'sha256:web-img-old']])
    const refCalls = vi.mocked(logger.info).mock.calls
      .map((c, i) => ({ c, order: vi.mocked(logger.info).mock.invocationCallOrder[i] }))
      .filter(({ c }) => c[1] === 'Rollback reference before hoist')
    expect(refCalls.map(({ c }) => c[0])).toEqual([
      expect.objectContaining({ stackName: 'app', service: 'web', image: 'nginx:1.27', previousImage: `nginx@${OLD}` }),
    ])
    expect(refCalls[0]?.order).toBeLessThan(vi.mocked(portainer.redeployStack).mock.invocationCallOrder[0] ?? 0)
  })

  it('T4 : inspection en échec (même un 401) : le PUT part quand même, repli sur le descripteur', async () => {
    const portainer = await import('../../services/portainer')
    const { logger } = await import('../../logger')
    const MANIFEST = `sha256:${'e'.repeat(64)}`
    vi.mocked(portainer.getImageInspection).mockRejectedValue(new Error('PORTAINER_AUTH_FAILED'))
    const { putSent } = await stubPortainer([{ ...web, digest: MANIFEST }, cache])

    await runJob()

    expect(putSent()).toBe(true)
    expect(vi.mocked(logger.info)).toHaveBeenCalledWith(
      expect.objectContaining({ service: 'web', previousImage: `nginx@${MANIFEST}`, source: 'manifest-descriptor' }),
      'Rollback reference before hoist',
    )
  })

  it('T4 : image orpheline (tag avancé, Image = sha256) : dépôt pris dans le compose, jamais dans le digest pur', async () => {
    const portainer = await import('../../services/portainer')
    const composeResolver = await import('../../services/composeResolver')
    const { normalizeImageRef } = await import('../../services/imageVersion')
    const { logger } = await import('../../logger')
    const OLD = `sha256:${'f'.repeat(64)}`
    const dangling = `sha256:${'9'.repeat(64)}`
    vi.mocked(composeResolver.resolveEffectiveImageRef).mockResolvedValueOnce({
      image: 'nginx:1.27', ref: normalizeImageRef('nginx:1.27'), resolutionAttempted: true, resolved: true,
    })
    vi.mocked(portainer.getImageInspection).mockResolvedValue({ repoDigests: [`nginx@${OLD}`] })
    await stubPortainer([{ ...web, image: dangling }, cache])

    await runJob()

    expect(vi.mocked(logger.info)).toHaveBeenCalledWith(
      expect.objectContaining({ service: 'web', image: 'library/nginx:1.27', previousImage: `nginx@${OLD}`, source: 'repo-digests' }),
      'Rollback reference before hoist',
    )
  })
})
