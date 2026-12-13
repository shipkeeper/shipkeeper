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
    insertInto: vi.fn(),
  },
}))

vi.mock('../../services/scheduler', () => ({
  restartScheduler: vi.fn(),
}))

vi.mock('node-cron', () => ({
  default: {
    validate: vi.fn().mockReturnValue(true),
  },
}))

import { db } from '../../db/client'
import { restartScheduler } from '../../services/scheduler'

const mockDb = db as unknown as {
  selectFrom: ReturnType<typeof vi.fn>
  insertInto: ReturnType<typeof vi.fn>
}
const mockRestartScheduler = restartScheduler as ReturnType<typeof vi.fn>

const defaultPrefs = [
  { key: 'scheduler.cron', value: '"0 23 * * 0"' },
  { key: 'logs.retention_days', value: '90' },
  { key: 'deploy.stale_retry_max_attempts', value: '12' },
  { key: 'notifications.ntfy.enabled', value: 'false' },
]

function makeSelectChain(rows: { key: string; value: string }[]) {
  const chain = {
    select: vi.fn(),
    execute: vi.fn().mockResolvedValue(rows),
  }
  chain.select.mockReturnValue(chain)
  return chain
}

function makeInsertChain() {
  const chain = {
    values: vi.fn(),
    onConflict: vi.fn(),
    execute: vi.fn().mockResolvedValue({}),
  }
  chain.values.mockReturnValue(chain)
  chain.onConflict.mockReturnValue(chain)
  return chain
}

async function makeApp(): Promise<express.Express> {
  const { settingsRouter } = await import('../../routes/settings')
  const app = express()
  app.use(express.json())
  app.use('/api/settings', settingsRouter)
  return app
}

describe('GET /api/settings', () => {
  let app: express.Express
  let testServer: TestServer

  beforeEach(async () => {
    vi.clearAllMocks()
    mockUserRole.value = 'viewer'
    app = await makeApp()
    testServer = await createTestServer(app)
  })

  afterEach(async () => {
    await testServer.close()
  })

  it('returns parsed settings for viewer+', async () => {
    mockDb.selectFrom.mockReturnValue(makeSelectChain(defaultPrefs))

    const res = await request(testServer.server).get('/api/settings')

    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({
      cron: '0 23 * * 0',
      logRetention: 90,
      staleRetryMaxAttempts: 12,
      notifications: { ntfy: { enabled: false } },
    })
    expect(res.body).not.toHaveProperty('language')
    expect(res.body.notifications).toEqual({ ntfy: { enabled: false } })
  })
})

describe('PUT /api/settings/notifications', () => {
  let app: express.Express
  let testServer: TestServer

  beforeEach(async () => {
    vi.clearAllMocks()
    mockUserRole.value = 'operator'
    app = await makeApp()
    mockDb.selectFrom.mockReturnValue(makeSelectChain(defaultPrefs))
    mockDb.insertInto.mockReturnValue(makeInsertChain())
    testServer = await createTestServer(app)
  })

  afterEach(async () => {
    await testServer.close()
  })

  it('persists notifications for operator', async () => {
    const insertChain = makeInsertChain()
    mockDb.insertInto.mockReturnValue(insertChain)

    const res = await request(testServer.server)
      .put('/api/settings/notifications')
      .send({ notifications: { ntfy: { enabled: true } } })

    expect(res.status).toBe(200)
    expect(insertChain.values).toHaveBeenCalledWith(
      expect.objectContaining({ key: 'notifications.ntfy.enabled', value: 'true' })
    )
    const writtenKeys = insertChain.values.mock.calls.map(([row]) => (row as { key: string }).key)
    expect(writtenKeys).not.toContain('notifications.ntfy.url')
    expect(writtenKeys).not.toContain('notifications.ntfy.topic')
    expect(writtenKeys).not.toContain('notifications.inapp.scan_done')
  })

  it('returns 400 when ntfy url/topic are sent (configured via env only)', async () => {
    const res = await request(testServer.server)
      .put('/api/settings/notifications')
      .send({ notifications: { ntfy: { enabled: true, url: 'https://ntfy.sh', topic: 'x' } } })

    expect(res.status).toBe(400)
  })

  it('returns 400 when the removed in-app scanDone toggle is sent', async () => {
    const res = await request(testServer.server)
      .put('/api/settings/notifications')
      .send({ notifications: { ntfy: { enabled: true }, inapp: { scanDone: false } } })

    expect(res.status).toBe(400)
  })

  it('returns 403 for viewer', async () => {
    mockUserRole.value = 'viewer'

    const res = await request(testServer.server)
      .put('/api/settings/notifications')
      .send({ notifications: { ntfy: { enabled: true } } })

    expect(res.status).toBe(403)
  })

  it('returns 400 when extra fields are sent (strict schema)', async () => {
    const res = await request(testServer.server)
      .put('/api/settings/notifications')
      .send({ notifications: { ntfy: { enabled: true } }, cron: '0 6 * * *' })

    expect(res.status).toBe(400)
  })
})

describe('PUT /api/settings/scheduler', () => {
  let app: express.Express
  let testServer: TestServer

  beforeEach(async () => {
    vi.clearAllMocks()
    mockUserRole.value = 'operator'
    app = await makeApp()
    mockDb.selectFrom.mockReturnValue(makeSelectChain(defaultPrefs))
    mockDb.insertInto.mockReturnValue(makeInsertChain())
    testServer = await createTestServer(app)
  })

  afterEach(async () => {
    await testServer.close()
  })

  it('updates cron and calls restartScheduler for operator', async () => {
    const res = await request(testServer.server).put('/api/settings/scheduler').send({ cron: '0 6 * * *' })

    expect(res.status).toBe(200)
    expect(mockRestartScheduler).toHaveBeenCalledWith('0 6 * * *')
  })

  it('returns 403 for viewer', async () => {
    mockUserRole.value = 'viewer'

    const res = await request(testServer.server).put('/api/settings/scheduler').send({ cron: '0 6 * * *' })

    expect(res.status).toBe(403)
  })

  it('returns 400 for invalid cron expression', async () => {
    const cron = await import('node-cron')
    const cronModule = cron as unknown as { default: { validate: ReturnType<typeof vi.fn> } }
    cronModule.default.validate.mockReturnValue(false)

    const res = await request(testServer.server).put('/api/settings/scheduler').send({ cron: 'not-a-cron' })

    expect(res.status).toBe(400)
  })
})

describe('PUT /api/settings/stale-recheck', () => {
  let app: express.Express
  let testServer: TestServer

  beforeEach(async () => {
    vi.clearAllMocks()
    mockUserRole.value = 'operator'
    app = await makeApp()
    mockDb.selectFrom.mockReturnValue(makeSelectChain(defaultPrefs))
    mockDb.insertInto.mockReturnValue(makeInsertChain())
    testServer = await createTestServer(app)
  })

  afterEach(async () => {
    await testServer.close()
  })

  it('persists staleRetryMaxAttempts for operator - consommé au prochain cycle du cron staleRecheck', async () => {
    const insertChain = makeInsertChain()
    mockDb.insertInto.mockReturnValue(insertChain)

    const res = await request(testServer.server).put('/api/settings/stale-recheck').send({ staleRetryMaxAttempts: 25 })

    expect(res.status).toBe(200)
    expect(insertChain.values).toHaveBeenCalledWith(
      expect.objectContaining({ key: 'deploy.stale_retry_max_attempts', value: '25' })
    )
  })

  it('returns 403 for viewer', async () => {
    mockUserRole.value = 'viewer'

    const res = await request(testServer.server).put('/api/settings/stale-recheck').send({ staleRetryMaxAttempts: 25 })

    expect(res.status).toBe(403)
  })
})

describe('PUT /api/settings/logs', () => {
  let app: express.Express
  let testServer: TestServer

  beforeEach(async () => {
    vi.clearAllMocks()
    mockUserRole.value = 'admin'
    app = await makeApp()
    mockDb.selectFrom.mockReturnValue(makeSelectChain(defaultPrefs))
    mockDb.insertInto.mockReturnValue(makeInsertChain())
    testServer = await createTestServer(app)
  })

  afterEach(async () => {
    await testServer.close()
  })

  it('persists logRetention for admin', async () => {
    const insertChain = makeInsertChain()
    mockDb.insertInto.mockReturnValue(insertChain)

    const res = await request(testServer.server).put('/api/settings/logs').send({ logRetention: 30 })

    expect(res.status).toBe(200)
    expect(insertChain.values).toHaveBeenCalledWith(
      expect.objectContaining({ key: 'logs.retention_days', value: '30' })
    )
  })

  it('returns 403 for operator', async () => {
    mockUserRole.value = 'operator'

    const res = await request(testServer.server).put('/api/settings/logs').send({ logRetention: 30 })

    expect(res.status).toBe(403)
  })
})
