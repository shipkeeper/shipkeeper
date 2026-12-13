import { describe, it, expect, beforeEach, vi } from 'vitest'
import request from 'supertest'
import express from 'express'
import { createTestServer } from '../helpers/testServer'

// securityHeaders reads env.EXTERNAL_TLS_ENABLED at module load (backend/middleware/security.ts)
// - each branch needs its own fresh module instance, mocked before import, same pattern as
// backend/__tests__/index.test.ts for the other env-driven startup behavior.
async function buildAppWithEnv(externalTlsEnabled: boolean) {
  vi.resetModules()
  vi.doMock('../../config/env', () => ({
    env: { EXTERNAL_TLS_ENABLED: externalTlsEnabled },
  }))
  const { securityHeaders } = await import('../../middleware/security')
  const app = express()
  app.use(securityHeaders)
  app.get('/probe', (_req, res) => res.json({ ok: true }))
  return app
}

describe('securityHeaders (Helmet) - EXTERNAL_TLS_ENABLED=false (HTTP direct, comportement actuel)', () => {
  beforeEach(() => {
    vi.resetModules()
  })

  it("n'envoie pas l'en-tête Strict-Transport-Security (HSTS désactivé pour le HTTP direct)", async () => {
    const app = await buildAppWithEnv(false)
    const testServer = await createTestServer(app)
    try {
      const res = await request(testServer.server).get('/probe')
      expect(res.headers['strict-transport-security']).toBeUndefined()
    } finally {
      await testServer.close()
    }
  })

  it("la CSP ne contient pas la directive upgrade-insecure-requests", async () => {
    const app = await buildAppWithEnv(false)
    const testServer = await createTestServer(app)
    try {
      const res = await request(testServer.server).get('/probe')
      expect(res.headers['content-security-policy']).toBeDefined()
      expect(res.headers['content-security-policy']).not.toContain('upgrade-insecure-requests')
    } finally {
      await testServer.close()
    }
  })

  it('conserve les autres protections Helmet par défaut (ex: X-Content-Type-Options)', async () => {
    const app = await buildAppWithEnv(false)
    const testServer = await createTestServer(app)
    try {
      const res = await request(testServer.server).get('/probe')
      expect(res.headers['x-content-type-options']).toBe('nosniff')
    } finally {
      await testServer.close()
    }
  })
})

describe('securityHeaders (Helmet) - EXTERNAL_TLS_ENABLED=true (déploiement HTTPS, ex. derrière Caddy)', () => {
  beforeEach(() => {
    vi.resetModules()
  })

  it('envoie Strict-Transport-Security (HSTS réactivé, TLS externe présent)', async () => {
    const app = await buildAppWithEnv(true)
    const testServer = await createTestServer(app)
    try {
      const res = await request(testServer.server).get('/probe')
      expect(res.headers['strict-transport-security']).toBeDefined()
    } finally {
      await testServer.close()
    }
  })

  it('la CSP contient la directive upgrade-insecure-requests', async () => {
    const app = await buildAppWithEnv(true)
    const testServer = await createTestServer(app)
    try {
      const res = await request(testServer.server).get('/probe')
      expect(res.headers['content-security-policy']).toBeDefined()
      expect(res.headers['content-security-policy']).toContain('upgrade-insecure-requests')
    } finally {
      await testServer.close()
    }
  })

  it('conserve les autres protections Helmet par défaut (ex: X-Content-Type-Options)', async () => {
    const app = await buildAppWithEnv(true)
    const testServer = await createTestServer(app)
    try {
      const res = await request(testServer.server).get('/probe')
      expect(res.headers['x-content-type-options']).toBe('nosniff')
    } finally {
      await testServer.close()
    }
  })
})
