import { describe, it, expect, vi } from 'vitest'
import request from 'supertest'
import express from 'express'
import { createTestServer } from '../helpers/testServer'

vi.mock('../../logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}))

vi.mock('../../config/env', () => ({
  env: { SHIPKEEPER_VERSION: '1.0.2', DEFAULT_LANGUAGE: 'en', AUTH_SECRET: 'never-returned' },
}))

// La garde d'authentification (401 sans session) est vérifiée sur la vraie application, dans
// index.integration.test.ts. Ici, le routeur seul, comme derrière la garde pour un viewer.
describe('GET /api/about', () => {
  it('renvoie seulement la version', async () => {
    const { aboutRouter } = await import('../../routes/about')
    const app = express()
    app.use('/api', aboutRouter)
    const testServer = await createTestServer(app)
    try {
      const res = await request(testServer.server).get('/api/about')
      expect(res.status).toBe(200)
      expect(res.body).toEqual({ version: '1.0.2' })
    } finally {
      await testServer.close()
    }
  })
})
