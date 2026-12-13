import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import request from 'supertest'
import express from 'express'
import cookieParser from 'cookie-parser'
import type { Request, Response, NextFunction } from 'express'
import { createTestServer, type TestServer } from '../helpers/testServer'

vi.mock('../../logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}))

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

vi.mock('../../services/staleRecheck', () => ({
  triggerRecheck: vi.fn(),
}))

describe('images routes', () => {
  let app: express.Express
  let testServer: TestServer

  beforeEach(async () => {
    vi.clearAllMocks()
    mockUserRole.value = 'operator'
    const { imagesRouter } = await import('../../routes/images')
    app = express()
    app.use(express.json())
    app.use(cookieParser())
    app.use('/api', imagesRouter)
    testServer = await createTestServer(app)
  })

  afterEach(async () => {
    await testServer.close()
  })

  describe('POST /api/images/recheck', () => {
    it('retourne 200 et déclenche triggerRecheck avec imageName + environmentId', async () => {
      const { triggerRecheck } = await import('../../services/staleRecheck')
      const mockTrigger = triggerRecheck as ReturnType<typeof vi.fn>
      mockTrigger.mockResolvedValue('started')

      const res = await request(testServer.server)
        .post('/api/images/recheck')
        .send({ imageName: 'library/nginx:latest', environmentId: 1 })

      expect(res.status).toBe(200)
      expect(mockTrigger).toHaveBeenCalledWith('library/nginx:latest', 1, expect.anything())
    })

    it('déclenche triggerRecheck avec countsTowardBudget: false - un clic manuel ne consomme pas le budget de tentatives du cron', async () => {
      const { triggerRecheck } = await import('../../services/staleRecheck')
      const mockTrigger = triggerRecheck as ReturnType<typeof vi.fn>
      mockTrigger.mockResolvedValue('started')

      await request(testServer.server)
        .post('/api/images/recheck')
        .send({ imageName: 'library/nginx:latest', environmentId: 1 })

      expect(mockTrigger).toHaveBeenCalledWith('library/nginx:latest', 1, { countsTowardBudget: false })
    })

    it('retourne 409 si un recheck est déjà en cours pour cette entrée (réutilise la garde de staleRecheck.ts, ne la duplique pas)', async () => {
      const { triggerRecheck } = await import('../../services/staleRecheck')
      const mockTrigger = triggerRecheck as ReturnType<typeof vi.fn>
      mockTrigger.mockResolvedValue('already-in-progress')

      const res = await request(testServer.server)
        .post('/api/images/recheck')
        .send({ imageName: 'library/nginx:latest', environmentId: 1 })

      expect(res.status).toBe(409)
      expect(res.body).toMatchObject({ error: 'RECHECK_IN_PROGRESS' })
    })

    it('retourne 400 si imageName manquant', async () => {
      const res = await request(testServer.server)
        .post('/api/images/recheck')
        .send({ environmentId: 1 })

      expect(res.status).toBe(400)
    })

    it('retourne 400 si environmentId invalide', async () => {
      const res = await request(testServer.server)
        .post('/api/images/recheck')
        .send({ imageName: 'library/nginx:latest', environmentId: -1 })

      expect(res.status).toBe(400)
    })

    it('retourne 403 si rôle viewer', async () => {
      mockUserRole.value = 'viewer'

      const res = await request(testServer.server)
        .post('/api/images/recheck')
        .send({ imageName: 'library/nginx:latest', environmentId: 1 })

      expect(res.status).toBe(403)
    })

    it('retourne 200 si rôle admin (hiérarchie admin > operator)', async () => {
      mockUserRole.value = 'admin'
      const { triggerRecheck } = await import('../../services/staleRecheck')
      const mockTrigger = triggerRecheck as ReturnType<typeof vi.fn>
      mockTrigger.mockResolvedValue('started')

      const res = await request(testServer.server)
        .post('/api/images/recheck')
        .send({ imageName: 'library/nginx:latest', environmentId: 1 })

      expect(res.status).toBe(200)
    })
  })
})
