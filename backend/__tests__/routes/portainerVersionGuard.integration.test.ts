import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import request from 'supertest'
import express from 'express'
import type { Request, Response, NextFunction } from 'express'
import { createTestServer, type TestServer } from '../helpers/testServer'

// Chaîne réelle vérification → cache → décision : services/portainer.ts, services/portainerStatus.ts,
// routes/jobs.ts et routes/portainer.ts ne sont pas mockés. Seuls fetch (Portainer simulé),
// l'authentification et la file de déploiement le sont.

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
  env: { PORTAINER_URL: 'http://portainer.test', NODE_ENV: 'test', excludedStacks: [] },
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

// Services de GET /api/health/status autres que Portainer : hors de ce que ces tests mesurent.
vi.mock('../../services/ntfy', () => ({ checkNtfyConnectivity: vi.fn().mockResolvedValue('not_configured') }))
vi.mock('../../services/dockerhubStatus', () => ({ checkDockerhubStatus: vi.fn().mockResolvedValue('not_configured') }))
vi.mock('../../services/llm/factory', () => ({ getLLMClient: vi.fn().mockReturnValue(null) }))

vi.mock('../../services/deployQueue', () => ({
  enqueueRedeploy: vi.fn().mockResolvedValue({ jobId: 'job-1', alreadyExists: false }),
  getJobStatus: vi.fn(),
}))

process.env['PORTAINER_API_KEY'] = 'test-secret-key-12345'

const mockFetch = vi.fn()

function portainerAt(version: string) {
  mockFetch.mockImplementation((url: string) => {
    const body = url.endsWith('/api/system/status') ? { Version: version, InstanceID: 'x' } : { Id: 1, Name: 'myapp', EndpointId: 1 }
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) } as Response)
  })
}

describe('seuil de compatibilité 2.27.0 - de la vérification au refus du hissage', () => {
  let testServer: TestServer

  beforeEach(async () => {
    vi.resetModules()
    vi.clearAllMocks()
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-10-24T12:00:00Z'))
    vi.stubGlobal('fetch', mockFetch)
    const { jobsRouter } = await import('../../routes/jobs')
    const { portainerRouter } = await import('../../routes/portainer')
    const { healthRouter } = await import('../../routes/health')
    const app = express()
    app.use(express.json())
    app.use('/api', jobsRouter)
    app.use('/api', portainerRouter)
    app.use(healthRouter)
    testServer = await createTestServer(app)
  })

  afterEach(async () => {
    await testServer.close()
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  async function startWith(version: string) {
    portainerAt(version)
    const { refreshPortainerStatus } = await import('../../services/portainerStatus')
    await refreshPortainerStatus()
    mockFetch.mockClear()
  }

  const hoist = () => request(testServer.server).post('/api/stacks/42/redeploy').send({})

  it('sous le seuil (2.20.0) → 409 E003, aucun job, aucun appel vers Portainer (donc aucun PUT)', async () => {
    await startWith('2.20.0')
    const { enqueueRedeploy } = await import('../../services/deployQueue')

    const res = await hoist()

    expect(res.status).toBe(409)
    expect(res.body).toEqual({ error: 'HOIST_BLOCKED', code: 'E003', portainerStatus: 'too_old' })
    expect(enqueueRedeploy).not.toHaveBeenCalled()
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('version non maintenue mais compatible (2.33.6) → hissage accepté, maintained: false', async () => {
    await startWith('2.33.6')
    const { enqueueRedeploy } = await import('../../services/deployQueue')

    expect((await hoist()).status).toBe(200)
    expect(enqueueRedeploy).toHaveBeenCalledWith(42, 'myapp', 1, 'op')
    const version = await request(testServer.server).get('/api/portainer/status')
    expect(version.body).toMatchObject({ status: 'ok', version: '2.33.6', compatible: true, maintained: false })
  })

  it('version compatible et maintenue (2.45.2) → hissage accepté, compatible et maintained', async () => {
    await startWith('2.45.2')

    expect((await hoist()).status).toBe(200)
    const version = await request(testServer.server).get('/api/portainer/status')
    expect(version.body).toEqual({
      status: 'ok',
      checkedAt: '2026-10-24T12:00:00.000Z',
      version: '2.45.2',
      compatible: true,
      maintained: true,
      minimumRequired: '2.27.0',
      maintainedLines: [
        { line: '2.39', endOfSupport: '2026-11' },
        { line: '2.45', endOfSupport: '2027-05' },
      ],
    })
  })

  it('GET /api/portainer/status répété → servi depuis le cache, aucun appel sortant', async () => {
    await startWith('2.45.2')

    for (let i = 0; i < 5; i++) {
      expect((await request(testServer.server).get('/api/portainer/status')).status).toBe(200)
    }
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it("GET /api/health/status répété, même au-delà du délai de revérification → cache, aucun appel vers Portainer", async () => {
    await startWith('2.45.2')
    vi.setSystemTime(new Date('2026-10-24T13:00:00Z'))

    for (let i = 0; i < 3; i++) {
      const res = await request(testServer.server).get('/api/health/status')
      expect(res.status).toBe(200)
      expect(res.body.portainer).toBe('connected')
    }
    expect(mockFetch).not.toHaveBeenCalled()
  })
})
