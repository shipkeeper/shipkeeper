import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import request from 'supertest'
import express from 'express'
import type { Request, Response, NextFunction } from 'express'
import { createTestServer, type TestServer } from '../helpers/testServer'

vi.mock('../../logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}))

vi.mock('../../middleware/auth', () => ({
  requireAuth: () => (req: Request, _res: Response, next: NextFunction) => {
    req.user = { id: 'u1', username: 'op', role: 'operator' }
    next()
  },
}))

vi.mock('../../services/ntfy', () => ({
  checkNtfyConnectivity: vi.fn(),
}))

vi.mock('../../services/portainerStatus', () => ({
  getPortainerStatus: vi.fn(),
  refreshPortainerStatus: vi.fn(),
}))

vi.mock('../../services/llm/factory', () => ({
  getLLMClient: vi.fn().mockReturnValue(null),
}))

vi.mock('../../services/dockerhubStatus', () => ({
  checkDockerhubStatus: vi.fn(),
}))

import { checkNtfyConnectivity } from '../../services/ntfy'
import { getPortainerStatus, refreshPortainerStatus } from '../../services/portainerStatus'
import { checkDockerhubStatus } from '../../services/dockerhubStatus'

const mockNtfy = checkNtfyConnectivity as ReturnType<typeof vi.fn>
const mockPortainer = getPortainerStatus as ReturnType<typeof vi.fn>

function portainerState(status: string) {
  return { status, version: '2.45.2', checkedAt: '2026-10-24T10:00:00.000Z' }
}
const mockDockerhub = checkDockerhubStatus as ReturnType<typeof vi.fn>

describe('GET /health', () => {
  it('returns ok without auth', async () => {
    const { healthRouter } = await import('../../routes/health')
    const app = express()
    app.use(healthRouter)
    const testServer = await createTestServer(app)

    try {
      const res = await request(testServer.server).get('/health')
      expect(res.status).toBe(200)
      expect(res.body).toEqual({ status: 'ok' })
    } finally {
      await testServer.close()
    }
  })
})

describe('GET /api/health/status', () => {
  let app: express.Express
  let testServer: TestServer

  beforeEach(async () => {
    vi.clearAllMocks()
    mockDockerhub.mockResolvedValue('not_configured')
    const { healthRouter } = await import('../../routes/health')
    app = express()
    app.use(healthRouter)
    testServer = await createTestServer(app)
  })

  afterEach(async () => {
    await testServer.close()
  })

  it('returns connected status when portainer and ntfy are ok', async () => {
    mockPortainer.mockReturnValue(portainerState('ok'))
    mockNtfy.mockResolvedValue('connected')

    const res = await request(testServer.server).get('/api/health/status')

    expect(res.status).toBe(200)
    expect(res.body.portainer).toBe('connected')
    expect(res.body.ntfy).toBe('connected')
    expect(res.body.llm).toBe('not_configured')
    expect(res.body.airflow).toBe('not_configured')
  })

  it.each([
    { status: 'unreachable', expected: 'error' },
    { status: 'auth_failed', expected: 'error' },
    { status: 'too_old', expected: 'connected' },
  ])('Portainer $status → portainer: $expected, jamais de process.exit', async ({ status, expected }) => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)
    mockPortainer.mockReturnValue(portainerState(status))
    mockNtfy.mockResolvedValue('not_configured')

    const res = await request(testServer.server).get('/api/health/status')

    expect(res.status).toBe(200)
    expect(res.body.portainer).toBe(expected)
    expect(exitSpy).not.toHaveBeenCalled()
    exitSpy.mockRestore()
  })

  it('lit Portainer dans le cache, sans revérification', async () => {
    mockPortainer.mockReturnValue(portainerState('ok'))
    mockNtfy.mockResolvedValue('not_configured')

    await request(testServer.server).get('/api/health/status')

    expect(getPortainerStatus).toHaveBeenCalled()
    expect(refreshPortainerStatus).not.toHaveBeenCalled()
  })

  it('returns not_configured when ntfy not configured', async () => {
    mockPortainer.mockReturnValue(portainerState('ok'))
    mockNtfy.mockResolvedValue('not_configured')

    const res = await request(testServer.server).get('/api/health/status')

    expect(res.status).toBe(200)
    expect(res.body.ntfy).toBe('not_configured')
  })

  it.each(['connected', 'error', 'not_configured'] as const)(
    'forwards the Docker Hub credentials check result (%s)',
    async status => {
      mockPortainer.mockReturnValue(portainerState('ok'))
      mockNtfy.mockResolvedValue('not_configured')
      mockDockerhub.mockResolvedValue(status)

      const res = await request(testServer.server).get('/api/health/status')

      expect(res.status).toBe(200)
      expect(res.body.dockerhub).toBe(status)
    }
  )
})
