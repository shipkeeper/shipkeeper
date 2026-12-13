import { describe, it, expect, vi } from 'vitest'
import request from 'supertest'
import express from 'express'
import { createTestServer } from '../helpers/testServer'

vi.mock('../../logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}))

vi.mock('../../config/env', () => ({
  env: { DEFAULT_LANGUAGE: 'en' },
}))

describe('GET /api/config/public', () => {
  it('returns defaultLanguage without requiring auth', async () => {
    const { publicConfigRouter } = await import('../../routes/publicConfig')
    const app = express()
    app.use(publicConfigRouter)
    const testServer = await createTestServer(app)

    try {
      const res = await request(testServer.server).get('/api/config/public')

      expect(res.status).toBe(200)
      expect(res.body).toEqual({ defaultLanguage: 'en' })
    } finally {
      await testServer.close()
    }
  })
})
