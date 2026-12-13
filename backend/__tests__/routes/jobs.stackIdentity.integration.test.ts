import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import request from 'supertest'
import express from 'express'
import type { Request, Response, NextFunction } from 'express'
import { createTestServer, type TestServer } from '../helpers/testServer'
import { db } from '../../db/client'
import { logger } from '../../logger'
import { sendDeployNotification } from '../../services/ntfy'

// Chaîne réelle du hissage : routes/jobs.ts, services/deployQueue.ts et services/portainer.ts ne
// sont pas mockés. Seuls la réponse HTTP de Portainer, la base et les notifications sont simulées.
// Garde E021 (image construite localement) : couverte de bout en bout par
// imageClassification.integration.test.ts - ici, aucun service local.
vi.mock('../../services/localBuild', () => ({
  assertNoLocalBuild: vi.fn().mockResolvedValue(undefined),
  LocalBuildError: class LocalBuildError extends Error {},
}))

// Prédicat « hissable » de la route (readStackView) : stack hissable, ce fichier porte sur un autre contrôle.
vi.mock('../../services/stackView', () => ({
  readStackView: vi.fn().mockResolvedValue({ hoistable: true, hoistBlocker: null, images: [{ hasUpdate: true }] }),
}))

vi.mock('../../config/env', () => ({
  env: {
    PORTAINER_URL: 'http://portainer.test',
    excludedStacks: ['portainer'],
    MAX_CONCURRENT_DEPLOYS_PER_ENV: 2,
    DEPLOY_TIMEOUT_SECONDS: 0,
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

vi.mock('../../services/portainerStatus', () => ({
  getHoistBlocker: () => null,
  getPortainerStatus: () => ({ status: 'ok', version: '2.39.4', checkedAt: '2026-11-16T00:00:00.000Z' }),
}))
vi.mock('../../services/ntfy', () => ({ sendDeployNotification: vi.fn().mockResolvedValue(undefined) }))
vi.mock('../../services/registry', () => ({
  getRemoteDigest: vi.fn(),
  getResolutionStatus: vi.fn().mockResolvedValue(null),
  setResolutionStatus: vi.fn(),
}))
vi.mock('../../services/composeResolver', () => ({
  resolveEffectiveImageRef: vi.fn(async (image: string) => {
    const { normalizeImageRef } = await import('../../services/imageVersion')
    return { image, ref: normalizeImageRef(image), resolutionAttempted: false, resolved: false }
  }),
}))

const { dbChain, lastWrite } = vi.hoisted(() => {
  // Écriture de fin de job (finishJob, gardée sur un job encore actif) : une ligne modifiée ; une lecture : aucune ligne.
  const lastWrite = { isUpdate: false }
  const dbChain = {
    select: vi.fn(),
    set: vi.fn(),
    values: vi.fn(),
    where: vi.fn(),
    execute: vi.fn().mockResolvedValue([]),
    executeTakeFirst: vi.fn(() => Promise.resolve(lastWrite.isUpdate ? { numUpdatedRows: 1n } : null)),
  }
  dbChain.select.mockReturnValue(dbChain)
  dbChain.set.mockReturnValue(dbChain)
  dbChain.values.mockReturnValue(dbChain)
  dbChain.where.mockReturnValue(dbChain)
  return { dbChain, lastWrite }
})

vi.mock('../../db/client', () => {
  const db = {
    selectFrom: vi.fn(() => { lastWrite.isUpdate = false; return dbChain }),
    updateTable: vi.fn(() => { lastWrite.isUpdate = true; return dbChain }),
    insertInto: vi.fn(() => { lastWrite.isUpdate = false; return dbChain }),
    fn: { count: vi.fn().mockReturnValue({ as: vi.fn().mockReturnValue('count') }) },
    // Écritures d'avant le PUT (put_sent_at, instantané) : même chaîne simulée, dans la transaction.
    transaction: () => ({ execute: (run: (trx: unknown) => Promise<unknown>) => run(db) }),
  }
  return { db }
})

process.env['PORTAINER_API_KEY'] = 'test-secret-key-12345'

const ENVIRONMENT_ID = 7
// Le PUT de redéploiement part par le fetch du paquet undici (Agent aux délais dédiés), les autres appels
// par le fetch global : même mock pour les deux.
const { mockFetch } = vi.hoisted(() => ({ mockFetch: vi.fn() }))
vi.mock('undici', async importOriginal => ({
  ...await importOriginal<typeof import('undici')>(),
  fetch: (...args: unknown[]) => mockFetch(...args) as unknown,
}))

function portainerWithStack(name: string) {
  mockFetch.mockImplementation((url: string) => {
    const path = new URL(url).pathname
    let body: unknown = []
    if (path === '/api/stacks/42') {
      // Status 1 (active) : un Portainer synchrone répond au PUT avec la stack, sans Status 3.
      body = { Id: 42, Name: name, EndpointId: ENVIRONMENT_ID, Status: 1, Env: [], Option: null, GitConfig: null, AutoUpdate: null }
    }
    if (path === '/api/stacks/42/file') body = { StackFileContent: 'services: {}' }
    if (path.endsWith('/docker/containers/json')) {
      body = [{
        Id: 'c-web',
        Names: [`/${name}_web_1`],
        Image: 'nginx:latest',
        ImageID: 'sha256:local',
        State: 'running',
        Labels: { 'com.docker.compose.project': name, 'com.docker.compose.service': 'web' },
        ImageManifestDescriptor: { digest: 'sha256:local' },
      }]
    }
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) } as Response)
  })
}

function calledUrls() {
  return mockFetch.mock.calls.map(([url]) => String(url))
}

function writesToPortainer() {
  return mockFetch.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method !== undefined && (init as RequestInit).method !== 'GET')
}

describe('POST /api/stacks/:id/redeploy : identité de la stack relue dans Portainer', () => {
  let testServer: TestServer

  beforeEach(async () => {
    vi.clearAllMocks()
    vi.stubGlobal('fetch', mockFetch)
    const { jobsRouter } = await import('../../routes/jobs')
    const app = express()
    app.use(express.json())
    app.use('/api', jobsRouter)
    testServer = await createTestServer(app)
  })

  afterEach(async () => {
    await testServer.close()
    vi.unstubAllGlobals()
  })

  const hoist = () => request(testServer.server).post('/api/stacks/42/redeploy')

  it('POST direct sur une stack exclue → 409 E020, aucun job, aucune écriture vers Portainer', async () => {
    portainerWithStack('portainer')

    const res = await hoist()

    expect(res.status).toBe(409)
    expect(res.body).toEqual({ error: 'STACK_EXCLUDED', code: 'E020' })
    expect(db.insertInto).not.toHaveBeenCalled()
    expect(writesToPortainer()).toEqual([])
  })

  it.each([
    { field: 'stackName', body: { stackName: 'nom-falsifie' } },
    { field: 'environmentId', body: { environmentId: 99 } },
  ])('champ inconnu $field → 400, aucun appel vers Portainer, aucun job', async ({ body }) => {
    portainerWithStack('vraie-stack')

    const res = await hoist().send(body)

    expect(res.status).toBe(400)
    expect(mockFetch).not.toHaveBeenCalled()
    expect(db.insertInto).not.toHaveBeenCalled()
  })

  it("le PUT et la vérification post-déploiement portent sur l'EndpointId relu", async () => {
    portainerWithStack('vraie-stack')

    const res = await hoist()

    expect(res.status).toBe(200)
    await vi.waitFor(() => {
      expect(sendDeployNotification).toHaveBeenCalledWith({ stackName: 'vraie-stack', status: 'success' })
    })

    const [put] = writesToPortainer()
    expect(String(put?.[0])).toContain(`/api/stacks/42?endpointId=${ENVIRONMENT_ID.toString()}`)
    expect((put?.[1] as RequestInit).method).toBe('PUT')

    // Lecture des conteneurs avant le PUT, puis relecture finale de la vérification post-déploiement
    // (DEPLOY_TIMEOUT_SECONDS à 0 : le digest n'a pas changé, délai écoulé) : toujours sur cet environnement.
    await vi.waitFor(() => {
      const containerReads = calledUrls().filter(url => url.includes('/docker/containers/json'))
      expect(containerReads.length).toBeGreaterThanOrEqual(2)
      for (const url of containerReads) expect(url).toContain(`/api/endpoints/${ENVIRONMENT_ID.toString()}/`)
    })
    expect(calledUrls().filter(url => /\/api\/endpoints\/\d+\/docker/.test(url) && !url.includes(`/endpoints/${ENVIRONMENT_ID.toString()}/`))).toEqual([])

    const job = dbChain.values.mock.calls.map(([row]) => row as { environment_id?: number }).find(row => row.environment_id !== undefined)
    expect(job?.environment_id).toBe(ENVIRONMENT_ID)
  })

  it('job, historique, notification et logs portent le nom relu', async () => {
    portainerWithStack('vraie-stack')

    await hoist()

    await vi.waitFor(() => {
      expect(sendDeployNotification).toHaveBeenCalledWith({ stackName: 'vraie-stack', status: 'success' })
    })
    // Le job, l'instantané de ses services (une ligne par conteneur, sans nom de stack), puis l'historique.
    expect(vi.mocked(db.insertInto).mock.calls.map(([table]) => table)).toEqual(['deploy_jobs', 'deploy_job_services', 'deploy_history'])
    const inserted = dbChain.values.mock.calls.map(([row]) => row as unknown).filter(row => !Array.isArray(row)) as { stack_name?: string }[]
    expect(inserted.map(row => row.stack_name)).toEqual(['vraie-stack', 'vraie-stack'])
    expect(vi.mocked(logger.info).mock.calls.some(([ctx]) => (ctx as { stackName?: string }).stackName === 'vraie-stack')).toBe(true)
  })

  it('identité illisible dans Portainer → 502 E018, aucun job, aucune écriture', async () => {
    mockFetch.mockImplementation(() =>
      Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ Id: 42 }) } as Response)
    )

    const res = await hoist()

    expect(res.status).toBe(502)
    expect(res.body).toEqual({ error: 'STACK_READ_FAILED', code: 'E018' })
    expect(db.insertInto).not.toHaveBeenCalled()
    expect(writesToPortainer()).toEqual([])
  })
})
