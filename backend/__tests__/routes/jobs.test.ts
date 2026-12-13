import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import request from 'supertest'
import express from 'express'
import cookieParser from 'cookie-parser'
import type { Request, Response, NextFunction } from 'express'
import { createTestServer, type TestServer } from '../helpers/testServer'

// Garde E021 (image construite localement) : couverte de bout en bout par
// imageClassification.integration.test.ts - ici, aucun service local.
vi.mock('../../services/localBuild', () => ({
  assertNoLocalBuild: vi.fn().mockResolvedValue(undefined),
  LocalBuildError: class LocalBuildError extends Error {},
}))

vi.mock('../../config/env', () => ({
  env: {
    AUTH_SECRET: 'test-secret',
    AUTH_PROXY_ENABLED: false,
    AUTH_PROXY_HEADER: 'Remote-User',
    NODE_ENV: 'test',
    excludedStacks: [],
    DEPLOY_TIMEOUT_SECONDS: 180,
  },
}))

vi.mock('../../logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}))

// Role controlled per-test via this ref
const mockUserRole = { value: 'operator' as 'admin' | 'operator' | 'viewer' }

vi.mock('../../middleware/auth', () => {
  const ROLE_RANK: Record<string, number> = { viewer: 0, operator: 1, admin: 2 }
  return {
    requireAuth: (roles: string[] = []) => (req: Request, res: Response, next: NextFunction) => {
      const userRank = ROLE_RANK[mockUserRole.value] ?? 0
      const minRank = roles.length > 0 ? Math.min(...roles.map(r => ROLE_RANK[r] ?? 0)) : 0
      if (userRank < minRank) {
        res.status(403).json({ error: 'Forbidden' })
        return
      }
      req.user = { id: 'u1', username: 'test', role: mockUserRole.value }
      next()
    },
  }
})

// État Portainer contrôlé par test via ce ref - null : hissage permis.
const mockBlocker = { value: null as null | { portainerStatus: string; code: string } }

vi.mock('../../services/portainerStatus', () => ({
  getHoistBlocker: () => mockBlocker.value,
}))

vi.mock('../../services/portainer', () => ({
  getStackIdentity: vi.fn().mockResolvedValue({ name: 'myapp', environmentId: 1 }),
}))

// Vue serveur de la stack (readStackView : celle de GET /api/stacks, pour cette stack) - hissable par défaut.
const mockView = { value: { hoistable: true, hoistBlocker: null, images: [{ hasUpdate: true }] } as unknown, fails: false }
vi.mock('../../services/stackView', () => ({
  readStackView: vi.fn(() => mockView.fails ? Promise.reject(new Error('PORTAINER_HTTP_ERROR_502')) : Promise.resolve(mockView.value)),
}))

vi.mock('../../services/deployQueue', () => ({
  enqueueRedeploy: vi.fn(),
  getJobStatus: vi.fn(),
}))

vi.mock('../../db/client', () => ({
  db: {
    selectFrom: vi.fn().mockReturnValue({
      select: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          executeTakeFirst: vi.fn().mockResolvedValue(null),
        }),
      }),
    }),
  },
}))

describe('jobs routes', () => {
  let app: express.Express
  let testServer: TestServer

  beforeEach(async () => {
    vi.clearAllMocks()
    mockUserRole.value = 'operator'
    mockBlocker.value = null
    mockView.value = { hoistable: true, hoistBlocker: null, images: [{ hasUpdate: true }] }
    mockView.fails = false
    const { jobsRouter } = await import('../../routes/jobs')
    app = express()
    app.use(express.json())
    app.use(cookieParser())
    app.use('/api', jobsRouter)
    testServer = await createTestServer(app)
  })

  afterEach(async () => {
    await testServer.close()
  })

  describe('POST /api/stacks/:id/redeploy', () => {
    it('retourne 200 + jobId si job créé', async () => {
      const { enqueueRedeploy } = await import('../../services/deployQueue')
      const mockEnqueue = enqueueRedeploy as ReturnType<typeof vi.fn>
      mockEnqueue.mockReturnValue(Promise.resolve({ jobId: 'new-job-id', alreadyExists: false }))

      const res = await request(testServer.server)
        .post('/api/stacks/42/redeploy')
        .send({})

      expect(res.status).toBe(200)
      // waitSeconds : attente du frontend après le clic (DEPLOY_TIMEOUT_SECONDS, §3.6).
      expect(res.body).toEqual({ jobId: 'new-job-id', waitSeconds: 180 })
      expect(mockEnqueue).toHaveBeenCalledWith(42, 'myapp', 1, 'test')
    })

    it("sans corps de requête : accepté, l'actor vient de req.user", async () => {
      const { enqueueRedeploy } = await import('../../services/deployQueue')
      const mockEnqueue = enqueueRedeploy as ReturnType<typeof vi.fn>
      mockEnqueue.mockReturnValue(Promise.resolve({ jobId: 'new-job-id', alreadyExists: false }))

      const res = await request(testServer.server).post('/api/stacks/42/redeploy')

      expect(res.status).toBe(200)
      expect(mockEnqueue).toHaveBeenCalledWith(42, 'myapp', 1, 'test')
    })

    it.each([
      { field: 'stackName', body: { stackName: 'myapp' } },
      { field: 'environmentId', body: { environmentId: 1 } },
      { field: 'actor', body: { actor: 'attacker-supplied' } },
    ])('champ inconnu $field → 400, aucune lecture Portainer, aucun job', async ({ body, field }) => {
      const { enqueueRedeploy } = await import('../../services/deployQueue')
      const { getStackIdentity } = await import('../../services/portainer')

      const res = await request(testServer.server).post('/api/stacks/42/redeploy').send(body)

      expect(res.status).toBe(400)
      expect(JSON.stringify(res.body)).toContain(field)
      expect(getStackIdentity).not.toHaveBeenCalled()
      expect(enqueueRedeploy).not.toHaveBeenCalled()
    })

    it('retourne 409 + jobId si job déjà en cours', async () => {
      const { enqueueRedeploy } = await import('../../services/deployQueue')
      const mockEnqueue = enqueueRedeploy as ReturnType<typeof vi.fn>
      mockEnqueue.mockReturnValue(
        Promise.resolve({ jobId: 'existing-job', alreadyExists: true })
      )

      const res = await request(testServer.server)
        .post('/api/stacks/42/redeploy')
        .send({})

      expect(res.status).toBe(409)
      expect(res.body).toEqual({ error: 'DEPLOY_IN_PROGRESS', jobId: 'existing-job', waitSeconds: 180 })
    })

    it.each([
      { portainerStatus: 'unreachable', code: 'E001' },
      { portainerStatus: 'auth_failed', code: 'E002' },
      { portainerStatus: 'too_old', code: 'E003' },
    ])('Portainer $portainerStatus → 409 HOIST_BLOCKED ($code), aucun job créé', async ({ portainerStatus, code }) => {
      mockBlocker.value = { portainerStatus, code }
      const { enqueueRedeploy } = await import('../../services/deployQueue')

      const res = await request(testServer.server)
        .post('/api/stacks/42/redeploy')
        .send({})

      expect(res.status).toBe(409)
      expect(res.body).toEqual({ error: 'HOIST_BLOCKED', code, portainerStatus })
      expect(enqueueRedeploy).not.toHaveBeenCalled()
    })

    it('retourne 400 si stackId invalide', async () => {
      const res = await request(testServer.server)
        .post('/api/stacks/abc/redeploy')
        .send({})

      expect(res.status).toBe(400)
    })

    it('retourne 403 si rôle viewer', async () => {
      mockUserRole.value = 'viewer'

      const res = await request(testServer.server)
        .post('/api/stacks/42/redeploy')
        .send({})

      expect(res.status).toBe(403)
    })

    it('retourne 200 si rôle admin (hiérarchie admin > operator)', async () => {
      mockUserRole.value = 'admin'
      const { enqueueRedeploy } = await import('../../services/deployQueue')
      const mockEnqueue = enqueueRedeploy as ReturnType<typeof vi.fn>
      mockEnqueue.mockReturnValue(Promise.resolve({ jobId: 'admin-job', alreadyExists: false }))

      const res = await request(testServer.server)
        .post('/api/stacks/42/redeploy')
        .send({})

      expect(res.status).toBe(200)
    })
  })

  // Hissage sans objet : la route applique le prédicat « hissable » (isHoistable) sur la vue serveur de la stack,
  // recalculée à la requête. Refus 409 E029, aucun job, donc aucun PUT.
  describe('POST /api/stacks/:id/redeploy : prédicat « hissable » côté serveur', () => {
    it.each([
      ['aucun service en mise à jour', { hoistable: false, hoistBlocker: null, images: [{ hasUpdate: false }] }],
      ['stack sans conteneur relevé (vue absente)', null],
    ])('%s → 409 NOTHING_TO_HOIST (E029), aucun job créé', async (_label, view) => {
      mockView.value = view
      const { enqueueRedeploy } = await import('../../services/deployQueue')
      const { readStackView } = await import('../../services/stackView')

      const res = await request(testServer.server).post('/api/stacks/42/redeploy').send({})

      expect(res.status).toBe(409)
      expect(res.body).toEqual({ error: 'NOTHING_TO_HOIST', code: 'E029' })
      expect(readStackView).toHaveBeenCalledWith(42, 1)
      expect(enqueueRedeploy).not.toHaveBeenCalled()
    })

    it('hissable → job créé', async () => {
      const { enqueueRedeploy } = await import('../../services/deployQueue')
      vi.mocked(enqueueRedeploy).mockResolvedValue({ jobId: 'new-job-id', alreadyExists: false })

      const res = await request(testServer.server).post('/api/stacks/42/redeploy').send({})

      expect(res.status).toBe(200)
      expect(enqueueRedeploy).toHaveBeenCalledTimes(1)
    })

    // Blocages qui ont leur propre réponse : un job en vol (409 DEPLOY_IN_PROGRESS avec son jobId, que l'interface suit)
    // et la stack Git (refus E019 par le job, inchangé).
    it.each([
      ['deploying', { error: 'DEPLOY_IN_PROGRESS', jobId: 'existing-job', waitSeconds: 180 }, 409, true],
      ['git-managed', { jobId: 'existing-job', waitSeconds: 180 }, 200, false],
    ] as const)('mise à jour disponible, blocage %s → la file répond comme avant', async (blocker, body, status, alreadyExists) => {
      mockView.value = { hoistable: false, hoistBlocker: blocker, images: [{ hasUpdate: true }] }
      const { enqueueRedeploy } = await import('../../services/deployQueue')
      vi.mocked(enqueueRedeploy).mockResolvedValue({ jobId: 'existing-job', alreadyExists })

      const res = await request(testServer.server).post('/api/stacks/42/redeploy').send({})

      expect(res.status).toBe(status)
      expect(res.body).toEqual(body)
    })

    // Job en vol pendant sa vérification : conteneur déjà recréé, plus de mise à jour dans la vue. L'interface doit
    // recevoir le jobId pour suivre le job, jamais un refus.
    it('job en vol, vue sans mise à jour (blocage deploying) → 409 DEPLOY_IN_PROGRESS, jamais E029', async () => {
      mockView.value = { hoistable: false, hoistBlocker: 'deploying', images: [{ hasUpdate: false }] }
      const { enqueueRedeploy } = await import('../../services/deployQueue')
      vi.mocked(enqueueRedeploy).mockResolvedValue({ jobId: 'existing-job', alreadyExists: true })

      const res = await request(testServer.server).post('/api/stacks/42/redeploy').send({})

      expect(res.status).toBe(409)
      expect(res.body).toEqual({ error: 'DEPLOY_IN_PROGRESS', jobId: 'existing-job', waitSeconds: 180 })
    })

    it('stack Git sans mise à jour → 409 NOTHING_TO_HOIST (E029)', async () => {
      mockView.value = { hoistable: false, hoistBlocker: 'git-managed', images: [{ hasUpdate: false }] }
      const { enqueueRedeploy } = await import('../../services/deployQueue')

      const res = await request(testServer.server).post('/api/stacks/42/redeploy').send({})

      expect(res.status).toBe(409)
      expect(res.body).toEqual({ error: 'NOTHING_TO_HOIST', code: 'E029' })
      expect(enqueueRedeploy).not.toHaveBeenCalled()
    })

    it('vue de la stack illisible (Portainer) → 502 STACK_READ_FAILED (E018), aucun job créé', async () => {
      mockView.fails = true
      const { enqueueRedeploy } = await import('../../services/deployQueue')

      const res = await request(testServer.server).post('/api/stacks/42/redeploy').send({})

      expect(res.status).toBe(502)
      expect(res.body).toEqual({ error: 'STACK_READ_FAILED', code: 'E018' })
      expect(enqueueRedeploy).not.toHaveBeenCalled()
    })
  })

  describe('GET /api/jobs/:jobId/status', () => {
    it('retourne le statut du job', async () => {
      const { getJobStatus } = await import('../../services/deployQueue')
      const mockGetStatus = getJobStatus as ReturnType<typeof vi.fn>
      mockGetStatus.mockReturnValue(
        Promise.resolve({
          status: 'running',
          updatedAt: new Date().toISOString(),
        })
      )

      const res = await request(testServer.server).get('/api/jobs/11111111-1111-4111-8111-111111111111/status')

      expect(res.status).toBe(200)
      expect(res.body.status).toBe('running')
    })

    it('retourne 404 si jobId inconnu', async () => {
      const { getJobStatus } = await import('../../services/deployQueue')
      const mockGetStatus = getJobStatus as ReturnType<typeof vi.fn>
      mockGetStatus.mockReturnValue(Promise.resolve(null))

      const res = await request(testServer.server).get('/api/jobs/22222222-2222-4222-8222-222222222222/status')

      expect(res.status).toBe(404)
    })

    it('retourne 400 si jobId n\'est pas un uuid valide', async () => {
      const res = await request(testServer.server).get('/api/jobs/not-a-uuid/status')

      expect(res.status).toBe(400)
    })
  })
})
