import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import request from 'supertest'
import express from 'express'
import type { Request, Response, NextFunction } from 'express'
import { createTestServer, type TestServer } from '../helpers/testServer'

vi.mock('../../config/env', () => ({
  env: {
    AUTH_SECRET: 'test-secret',
    AUTH_PROXY_ENABLED: false,
    AUTH_PROXY_HEADER: 'Remote-User',
    NODE_ENV: 'test',
  },
}))

vi.mock('../../logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}))

vi.mock('../../middleware/auth', () => ({
  requireAuth: () => (req: Request, _res: Response, next: NextFunction) => {
    req.user = { id: 'u1', username: 'admin', role: 'admin' }
    next()
  },
}))

vi.mock('../../services/portainer', () => ({
  getEnvironments: vi.fn(),
}))

describe('GET /api/environments', () => {
  let app: express.Express
  let testServer: TestServer

  beforeEach(async () => {
    vi.clearAllMocks()
    const { environmentsRouter } = await import('../../routes/environments')
    app = express()
    app.use(express.json())
    app.use('/api/environments', environmentsRouter)
    testServer = await createTestServer(app)
  })

  afterEach(async () => {
    await testServer.close()
  })

  it('retourne 200 + liste des environnements', async () => {
    const { getEnvironments } = await import('../../services/portainer')
    const mockGetEnvironments = getEnvironments as ReturnType<typeof vi.fn>
    mockGetEnvironments.mockReturnValue(
      Promise.resolve([{ id: 1, name: 'prod', status: 1, url: 'http://p.test', stackCount: 3 }])
    )

    const res = await request(testServer.server).get('/api/environments')

    expect(res.status).toBe(200)
    expect(res.body).toHaveLength(1)
    expect(res.body[0]).toMatchObject({ id: 1, name: 'prod', stackCount: 3 })
  })

  it('retourne 200 liste vide si Portainer hors ligne', async () => {
    const { getEnvironments } = await import('../../services/portainer')
    const mockGetEnvironments = getEnvironments as ReturnType<typeof vi.fn>
    mockGetEnvironments.mockReturnValue(Promise.resolve([]))

    const res = await request(testServer.server).get('/api/environments')

    expect(res.status).toBe(200)
    expect(res.body).toEqual([])
  })
})
