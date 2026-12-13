import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import request from 'supertest'
import express from 'express'
import type { Request, Response, NextFunction } from 'express'
import { createTestServer, type TestServer } from '../helpers/testServer'

vi.mock('../../logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}))

const mockUserRole = { value: 'admin' as 'admin' | 'operator' | 'viewer' }

vi.mock('../../middleware/auth', () => ({
  requireAuth: (roles: string[] = []) => (req: Request, res: Response, next: NextFunction) => {
    const rank = (r: string) => ({ admin: 3, operator: 2, viewer: 1 })[r] ?? 0
    const minRank = Math.min(...roles.map(rank))
    if (rank(mockUserRole.value) < minRank) {
      res.status(403).json({ error: 'Forbidden' }); return
    }
    req.user = { id: 'u1', username: 'admin', role: mockUserRole.value }
    next()
  },
}))

vi.mock('../../db/client', () => ({
  db: {
    selectFrom: vi.fn(),
  },
}))

vi.mock('../../services/scanner', () => ({
  purgeOldLogs: vi.fn(),
}))

import { db } from '../../db/client'
import { purgeOldLogs } from '../../services/scanner'

const mockDb = db as unknown as { selectFrom: ReturnType<typeof vi.fn> }
const mockPurge = purgeOldLogs as ReturnType<typeof vi.fn>

const scanRow = {
  id: 1,
  started_at: '2026-05-25T00:00:00.000Z',
  finished_at: '2026-05-25T00:01:00.000Z',
  environment: 'production',
  stacks_total: 5,
  updates_found: 1,
  errors: 0,
  envs_offline: 0,
  triggered_by: 'cron',
  actor: 'Scheduler',
}

const deployRow = {
  id: 2,
  started_at: '2026-05-24T20:00:00.000Z',
  finished_at: '2026-05-24T20:01:00.000Z',
  environment: 'production',
  stack_name: 'myapp',
  duration_ms: 45000,
  status: 'success',
  error_message: null,
  image_before: 'sha256:aaa',
  image_after: 'sha256:bbb',
  actor: 'alice',
}

const legacyScanRow = { ...scanRow, id: 3, actor: null }

function makeSelectAll(rows: unknown[]) {
  const chain = {
    selectAll: vi.fn(),
    select: vi.fn(),
    distinct: vi.fn(),
    where: vi.fn(),
    orderBy: vi.fn(),
    limit: vi.fn(),
    execute: vi.fn().mockResolvedValue(rows),
    executeTakeFirst: vi.fn().mockResolvedValue(rows[0]),
  }
  chain.selectAll.mockReturnValue(chain)
  chain.select.mockReturnValue(chain)
  chain.distinct.mockReturnValue(chain)
  chain.where.mockReturnValue(chain)
  chain.orderBy.mockReturnValue(chain)
  chain.limit.mockReturnValue(chain)
  return chain
}

describe('GET /api/logs', () => {
  let app: express.Express
  let testServer: TestServer

  beforeEach(async () => {
    vi.clearAllMocks()
    mockUserRole.value = 'admin'
    const { logsRouter } = await import('../../routes/logs')
    app = express()
    app.use(express.json())
    app.use('/api', logsRouter)
    testServer = await createTestServer(app)
  })

  afterEach(async () => {
    await testServer.close()
  })

  it('returns scan and deploy logs merged and sorted', async () => {
    mockDb.selectFrom
      .mockReturnValueOnce(makeSelectAll([scanRow]))
      .mockReturnValueOnce(makeSelectAll([deployRow]))

    const res = await request(testServer.server).get('/api/logs')

    expect(res.status).toBe(200)
    expect(res.body).toHaveLength(2)
    const types = (res.body as { type: string }[]).map(r => r.type)
    expect(types).toContain('scan')
    expect(types).toContain('deploy')
  })

  // Cas réel du 2026-11-08 : host-b, 8 stacks, 7 mises à jour, 1 image n8n en 429 → « ERROR ».
  it.each([
    { title: 'images en échec (errors > 0), sondage déroulé', row: { ...scanRow, errors: 1 }, status: 'success' },
    { title: 'aucune image en échec', row: scanRow, status: 'success' },
    { title: 'environnement non sondé (hors ligne, clé refusée)', row: { ...scanRow, stacks_total: 0, envs_offline: 1 }, status: 'error' },
  ])('statut du sondage - $title → $status', async ({ row, status }) => {
    mockDb.selectFrom.mockReturnValue(makeSelectAll([row]))

    const res = await request(testServer.server).get('/api/logs?type=scan')

    expect(res.status).toBe(200)
    expect((res.body as { status: string; details: { errors: number } }[])[0]).toMatchObject({ status, details: { errors: row.errors } })
  })

  it('filters by type=scan', async () => {
    mockDb.selectFrom.mockReturnValue(makeSelectAll([scanRow]))

    const res = await request(testServer.server).get('/api/logs?type=scan')

    expect(res.status).toBe(200)
    expect((res.body as { type: string }[]).every(r => r.type === 'scan')).toBe(true)
  })

  it('filters by type=deploy', async () => {
    mockDb.selectFrom.mockReturnValue(makeSelectAll([deployRow]))

    const res = await request(testServer.server).get('/api/logs?type=deploy')

    expect(res.status).toBe(200)
    expect((res.body as { type: string }[]).every(r => r.type === 'deploy')).toBe(true)
  })

  it('filters by actor', async () => {
    const scanChain = makeSelectAll([scanRow])
    mockDb.selectFrom
      .mockReturnValueOnce(scanChain)
      .mockReturnValueOnce(makeSelectAll([]))

    const res = await request(testServer.server).get('/api/logs?actor=Scheduler')

    expect(res.status).toBe(200)
    expect(scanChain.where).toHaveBeenCalledWith('actor', '=', 'Scheduler')
  })

  it('renvoie actor: null pour les entrées antérieures à cette fonctionnalité, sans planter', async () => {
    mockDb.selectFrom.mockReturnValueOnce(makeSelectAll([legacyScanRow]))

    const res = await request(testServer.server).get('/api/logs?type=scan')

    expect(res.status).toBe(200)
    expect((res.body as { actor: string | null }[])[0].actor).toBeNull()
  })

  it('rejects invalid limit with 400', async () => {
    const res = await request(testServer.server).get('/api/logs?limit=9999')

    expect(res.status).toBe(400)
  })
})

describe('GET /api/logs/actors', () => {
  let app: express.Express
  let testServer: TestServer

  beforeEach(async () => {
    vi.clearAllMocks()
    mockUserRole.value = 'admin'
    const { logsRouter } = await import('../../routes/logs')
    app = express()
    app.use(express.json())
    app.use('/api', logsRouter)
    testServer = await createTestServer(app)
  })

  afterEach(async () => {
    await testServer.close()
  })

  it('returns the distinct sorted actor list across both tables', async () => {
    mockDb.selectFrom
      .mockReturnValueOnce(makeSelectAll([{ actor: 'Scheduler' }, { actor: 'bob' }]))
      .mockReturnValueOnce(makeSelectAll([{ actor: 'alice' }, { actor: 'bob' }]))

    const res = await request(testServer.server).get('/api/logs/actors')

    expect(res.status).toBe(200)
    expect(res.body).toEqual(['Scheduler', 'alice', 'bob'])
  })
})

describe('DELETE /api/logs', () => {
  let app: express.Express
  let testServer: TestServer

  beforeEach(async () => {
    vi.clearAllMocks()
    mockUserRole.value = 'admin'
    const { logsRouter } = await import('../../routes/logs')
    app = express()
    app.use(express.json())
    app.use('/api', logsRouter)
    mockDb.selectFrom.mockReturnValue(makeSelectAll([{ value: '30' }]))
    mockPurge.mockResolvedValue(12)
    testServer = await createTestServer(app)
  })

  afterEach(async () => {
    await testServer.close()
  })

  it('purges old logs and returns deleted count + cutoff date', async () => {
    const res = await request(testServer.server).delete('/api/logs')

    expect(res.status).toBe(200)
    expect(res.body.deleted).toBe(12)
    expect(typeof res.body.before).toBe('string')
  })

  it('returns 403 for non-admin', async () => {
    mockUserRole.value = 'operator'

    const res = await request(testServer.server).delete('/api/logs')

    expect(res.status).toBe(403)
  })
})
