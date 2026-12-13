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
    req.user = { id: 'u1', username: 'admin', role: 'operator' }
    next()
  },
}))

vi.mock('../../services/scanner', () => ({
  runScan: vi.fn(),
  isScanRunning: vi.fn(),
}))

import { runScan, isScanRunning } from '../../services/scanner'

const mockRunScan = runScan as ReturnType<typeof vi.fn>
const mockIsScanRunning = isScanRunning as ReturnType<typeof vi.fn>

describe('POST /api/scan', () => {
  let app: express.Express
  let testServer: TestServer

  beforeEach(async () => {
    vi.clearAllMocks()
    const { scanRouter } = await import('../../routes/scan')
    app = express()
    app.use(express.json())
    app.use('/api', scanRouter)
    testServer = await createTestServer(app)
  })

  afterEach(async () => {
    await testServer.close()
  })

  it('triggers scan and returns result', async () => {
    mockIsScanRunning.mockReturnValue(false)
    mockRunScan.mockResolvedValue({ scanned: 5, updatesFound: 2, errors: 0 })

    const res = await request(testServer.server).post('/api/scan')

    expect(res.status).toBe(200)
    expect(res.body).toEqual({ scanned: 5, updatesFound: 2, errors: 0 })
  })

  it("résout l'actor depuis req.user (jamais depuis le body du client)", async () => {
    mockIsScanRunning.mockReturnValue(false)
    mockRunScan.mockResolvedValue({ scanned: 0, updatesFound: 0, errors: 0 })

    await request(testServer.server).post('/api/scan').send({ actor: 'attacker-supplied' })

    expect(mockRunScan).toHaveBeenCalledWith('manual', 'admin')
  })

  it('returns 409 if scan already running', async () => {
    mockIsScanRunning.mockReturnValue(true)

    const res = await request(testServer.server).post('/api/scan')

    expect(res.status).toBe(409)
    expect(res.body).toEqual({ error: 'SCAN_IN_PROGRESS' })
    expect(mockRunScan).not.toHaveBeenCalled()
  })

  it('transmet environmentId à runScan quand fourni dans le body', async () => {
    mockIsScanRunning.mockReturnValue(false)
    mockRunScan.mockResolvedValue({ scanned: 3, updatesFound: 0, errors: 0 })

    await request(testServer.server).post('/api/scan').send({ environmentId: 2 })

    expect(mockRunScan).toHaveBeenCalledWith('manual', 'admin', 2)
  })

  it('returns 400 si environmentId est invalide', async () => {
    mockIsScanRunning.mockReturnValue(false)

    const res = await request(testServer.server).post('/api/scan').send({ environmentId: -1 })

    expect(res.status).toBe(400)
    expect(mockRunScan).not.toHaveBeenCalled()
  })
})
