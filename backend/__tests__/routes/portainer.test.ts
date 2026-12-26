import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import request from 'supertest'
import express from 'express'
import type { Request, Response, NextFunction } from 'express'
import { createTestServer, type TestServer } from '../helpers/testServer'

vi.mock('../../logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}))

const statusResponse = {
  status: 'unreachable',
  checkedAt: '2026-10-24T10:00:00.000Z',
  version: '2.33.6',
  compatible: true,
  maintained: false,
  minimumRequired: '2.27.0',
  maintainedLines: [{ line: '2.45', endOfSupport: '2027-05' }],
}

// Session simulée : le rôle de l'utilisateur connecté, même modèle que images.test.ts. La vérification du jeton
// elle-même est couverte par index.integration.test.ts (401 sans jeton).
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

vi.mock('../../services/portainerStatus', () => ({
  getPortainerStatusResponse: vi.fn(() => statusResponse),
  refreshPortainerStatus: vi.fn(() => Promise.resolve()),
}))

import { getPortainerStatusResponse, refreshPortainerStatus } from '../../services/portainerStatus'

const mockFetch = vi.fn()

describe('routes /api/portainer/status', () => {
  let testServer: TestServer

  beforeEach(async () => {
    vi.clearAllMocks()
    mockUserRole.value = 'operator'
    vi.stubGlobal('fetch', mockFetch)
    const { portainerRouter } = await import('../../routes/portainer')
    const app = express()
    app.use('/api', portainerRouter)
    testServer = await createTestServer(app)
  })

  afterEach(async () => {
    await testServer.close()
    vi.unstubAllGlobals()
  })

  it('GET → état et version en cache, sans aucun appel sortant ni revérification', async () => {
    const res = await request(testServer.server).get('/api/portainer/status')

    expect(res.status).toBe(200)
    expect(res.body).toEqual(statusResponse)
    expect(getPortainerStatusResponse).toHaveBeenCalled()
    expect(refreshPortainerStatus).not.toHaveBeenCalled()
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('POST /recheck → revérification (limitée par le service), réponse relue après celle-ci', async () => {
    const res = await request(testServer.server).post('/api/portainer/status/recheck')

    expect(res.status).toBe(200)
    expect(res.body).toEqual(statusResponse)
    expect(refreshPortainerStatus).toHaveBeenCalledTimes(1)
    const refreshOrder = vi.mocked(refreshPortainerStatus).mock.invocationCallOrder[0] ?? Infinity
    const readOrder = vi.mocked(getPortainerStatusResponse).mock.invocationCallOrder[0] ?? -Infinity
    expect(refreshOrder).toBeLessThan(readOrder)
  })

  it('POST /recheck par un Admin → revérification', async () => {
    mockUserRole.value = 'admin'

    const res = await request(testServer.server).post('/api/portainer/status/recheck')

    expect(res.status).toBe(200)
    expect(refreshPortainerStatus).toHaveBeenCalledTimes(1)
  })

  it('POST /recheck par un Viewer → 403, aucune revérification ni appel sortant', async () => {
    mockUserRole.value = 'viewer'

    const res = await request(testServer.server).post('/api/portainer/status/recheck')

    expect(res.status).toBe(403)
    expect(refreshPortainerStatus).not.toHaveBeenCalled()
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('GET par un Viewer → état en cache, toujours lisible', async () => {
    mockUserRole.value = 'viewer'

    const res = await request(testServer.server).get('/api/portainer/status')

    expect(res.status).toBe(200)
    expect(res.body).toEqual(statusResponse)
  })

  it("GET /api/portainer/version n'existe plus : fusionné dans GET /api/portainer/status", async () => {
    const res = await request(testServer.server).get('/api/portainer/version')

    expect(res.status).toBe(404)
  })
})
