import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest'
import request from 'supertest'
import express from 'express'
import type { Request, Response, NextFunction } from 'express'
import { createTestServer, type TestServer } from '../helpers/testServer'
import type { DiscoveredService, RedeployHooks } from '../../services/portainer'

// Prédicat « hissable » appliqué par la route de hissage, sur la vraie chaîne : routes/jobs.ts, services/stackView.ts
// (la vue de GET /api/stacks) et services/deployQueue.ts, base SQLite en mémoire. Portainer et le registre sont simulés.
// Banc test-vm du 2026-12-06 : un hissage sans mise à jour était accepté par l'API (R3, R2 avec le cache).
vi.mock('../../config/env', () => ({
  env: {
    DB_PATH: ':memory:', MAX_CONCURRENT_DEPLOYS_PER_ENV: 2, DEPLOY_TIMEOUT_SECONDS: 0, excludedStacks: [],
    SHIPKEEPER_STACK_NAME: 'shipkeeper',
  },
}))

vi.mock('../../logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn(), debug: vi.fn() },
}))

vi.mock('../../middleware/auth', () => ({
  requireAuth: () => (req: Request, _res: Response, next: NextFunction) => {
    req.user = { id: 'u1', username: 'op', role: 'operator' }
    next()
  },
}))

vi.mock('../../services/portainer', () => ({
  getStacksForEnvironment: vi.fn(),
  getStackIdentity: vi.fn(),
  getEnvironments: vi.fn().mockResolvedValue([{ id: 1, name: 'test-vm' }]),
  getEnvironmentPlatform: vi.fn().mockResolvedValue({ architecture: 'amd64', os: 'linux' }),
  redeployStack: vi.fn(),
}))
vi.mock('../../services/registry', () => ({
  getRemoteDigest: vi.fn(),
  getResolutionStatus: vi.fn().mockResolvedValue(null),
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
  getPortainerStatus: vi.fn().mockReturnValue({ status: 'ok', version: '2.39.4', checkedAt: '2026-12-06T00:00:00.000Z' }),
}))
vi.mock('../../services/localBuild', () => ({
  assertNoLocalBuild: vi.fn().mockResolvedValue(undefined),
  findLocalBuildService: vi.fn().mockResolvedValue(null),
  LocalBuildError: class LocalBuildError extends Error {},
}))

const ENV_ID = 1
const STACK_ID = 12
const REMOTE_MANIFEST = 'sha256:app-manifest-new'

const app: DiscoveredService = {
  containerId: 'c-app-old', containerName: 'sk-r2-app-1', image: 'ttl.sh/test-vm-app:6h', imageId: 'sha256:app-index-old',
  digest: 'sha256:app-manifest-old', state: 'running', composeService: 'app',
}
const side: DiscoveredService = {
  containerId: 'c-side', containerName: 'sk-r2-side-1', image: 'busybox:1.36', imageId: 'sha256:side-index',
  digest: 'sha256:side-manifest', state: 'running', composeService: 'side',
}

let server: TestServer

async function stub(services: DiscoveredService[]): Promise<void> {
  const portainer = await import('../../services/portainer')
  const registry = await import('../../services/registry')
  vi.mocked(portainer.getStackIdentity).mockResolvedValue({ name: 'sk-r2', environmentId: ENV_ID })
  vi.mocked(portainer.getStacksForEnvironment).mockResolvedValue([
    { name: 'sk-r2', environmentId: ENV_ID, portainerStackId: STACK_ID, isManaged: true, gitManaged: false, services },
  ])
  // Registre : app a une nouvelle image, side est à jour.
  vi.mocked(registry.getRemoteDigest).mockImplementation(({ image }) => Promise.resolve({
    digest: image.startsWith('busybox') ? 'sha256:side-manifest' : REMOTE_MANIFEST,
    configDigest: null, checkedAt: '2026-12-06T00:00:00.000Z', fromCache: true, fetchFailed: false,
  }))
}

// PUT simulé : crochet appelé comme le vrai, puis échec signalé par Portainer (500 au corps Portainer, ≤ 2.40).
async function putFailsInPortainer(): Promise<void> {
  const portainer = await import('../../services/portainer')
  const { PortainerHttpError } = await import('../../lib/portainerHttpError')
  vi.mocked(portainer.redeployStack).mockImplementation(async (_stackId: number, _environmentId: number, hooks: RedeployHooks = {}) => {
    await hooks.beforePut?.({ updateDateBefore: 1_763_000_000 })
    throw new PortainerHttpError('PORTAINER_HTTP_ERROR_500', 500, true)
  })
}

async function settled(jobId: string): Promise<Record<string, unknown>> {
  const { db } = await import('../../db/client')
  return vi.waitFor(async () => {
    const job = await db.selectFrom('deploy_jobs').selectAll().where('id', '=', jobId).executeTakeFirstOrThrow()
    expect(['success', 'error', 'unknown']).toContain(job.status)
    return job
  }, { timeout: 5000, interval: 20 })
}

describe('POST /api/stacks/:id/redeploy : prédicat « hissable » sur la vraie chaîne', () => {
  beforeAll(async () => {
    const { runMigrations } = await import('../../db/client')
    await runMigrations()
  })

  beforeEach(async () => {
    vi.clearAllMocks()
    const { db } = await import('../../db/client')
    await db.deleteFrom('deploy_jobs').execute()
    await db.deleteFrom('deploy_history').execute()
    const { jobsRouter } = await import('../../routes/jobs')
    const expressApp = express()
    expressApp.use(express.json())
    expressApp.use('/api', jobsRouter)
    if (server !== undefined) await server.close()
    server = await createTestServer(expressApp)
  })

  it('après un E024, la mise à jour toujours disponible : un nouvel essai est accepté et un second PUT part', async () => {
    await stub([app, side])
    await putFailsInPortainer()
    const portainer = await import('../../services/portainer')

    const first = await request(server.server).post(`/api/stacks/${STACK_ID.toString()}/redeploy`).send({})
    expect(first.status).toBe(200)
    expect(await settled(first.body.jobId as string)).toMatchObject({ status: 'error', result_code: 'E024' })

    // Anciens conteneurs toujours en place (échec du tirage) : la vue serveur propose toujours la mise à jour.
    const retry = await request(server.server).post(`/api/stacks/${STACK_ID.toString()}/redeploy`).send({})

    expect(retry.status).toBe(200)
    expect(retry.body.jobId).not.toBe(first.body.jobId)
    expect(await settled(retry.body.jobId as string)).toMatchObject({ status: 'error', result_code: 'E024' })
    expect(portainer.redeployStack).toHaveBeenCalledTimes(2)
  })

  it('stack à jour (après un E028 : conteneur recréé sur la nouvelle image) → 409 NOTHING_TO_HOIST (E029), aucun job, aucun PUT', async () => {
    await stub([{ ...app, containerId: 'c-app-new', imageId: 'sha256:app-index-new', digest: REMOTE_MANIFEST, state: 'exited' }, side])
    const portainer = await import('../../services/portainer')

    const res = await request(server.server).post(`/api/stacks/${STACK_ID.toString()}/redeploy`).send({})

    expect(res.status).toBe(409)
    expect(res.body).toEqual({ error: 'NOTHING_TO_HOIST', code: 'E029' })
    const { db } = await import('../../db/client')
    expect(await db.selectFrom('deploy_jobs').selectAll().execute()).toEqual([])
    expect(portainer.redeployStack).not.toHaveBeenCalled()
  })
})
