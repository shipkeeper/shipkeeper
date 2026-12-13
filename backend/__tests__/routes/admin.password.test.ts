import { vi, describe, it, expect } from 'vitest'
import { randomUUID } from 'node:crypto'
import express from 'express'
import cookieParser from 'cookie-parser'
import supertest from 'supertest'
import { createTestServer } from '../helpers/testServer'

// Real in-memory SQLite DB (same pattern as auth.setup.test.ts / auth.login.test.ts) - a
// chain-mock cannot prove this path functionally: it never re-derives a real scrypt hash, so
// it can't distinguish "credentials_changed_at was set" (a security side-effect, already
// covered by admin.test.ts) from "the password actually changed" (the functional claim this
// file exists to prove). Only a real login round-trip through requireAuth + verifyPassword can
// prove that.
vi.mock('../../config/env', () => ({
  env: {
    AUTH_SECRET: 'test-secret-for-routes-32chars-min',
    AUTH_ACCESS_TOKEN_TTL: 900,
    AUTH_REFRESH_TOKEN_TTL: 28800,
    AUTH_PROXY_ENABLED: false,
    AUTH_PROXY_HEADER: 'Remote-User',
    NODE_ENV: 'test',
    DB_PATH: ':memory:',
    SETUP_TOKEN_TTL_SECONDS: 900,
  },
}))

vi.mock('../../logger', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
    debug: vi.fn(),
  },
}))

async function buildApp() {
  vi.resetModules()
  const { runMigrations, db } = await import('../../db/client')
  await runMigrations()
  const { hashPassword } = await import('../../services/auth')
  const now = new Date().toISOString()

  const adminId = randomUUID()
  await db
    .insertInto('users')
    .values({
      id: adminId,
      username: 'admin',
      password_hash: await hashPassword('AdminPassword1!'),
      role: 'admin',
      created_at: now,
      updated_at: now,
      credentials_changed_at: null,
      next_attempt_at: null,
    })
    .execute()

  const targetId = randomUUID()
  await db
    .insertInto('users')
    .values({
      id: targetId,
      username: 'target-user',
      password_hash: await hashPassword('OldPasswordA1!'),
      role: 'viewer',
      created_at: now,
      updated_at: now,
      credentials_changed_at: null,
      next_attempt_at: null,
    })
    .execute()

  const { authRouter } = await import('../../routes/auth')
  const { adminRouter } = await import('../../routes/admin')
  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  app.use('/api/auth', authRouter)
  app.use('/api/admin', adminRouter)
  return { app, targetId }
}

describe('PUT /api/admin/users/:id - le changement de mot de passe fonctionne réellement (pas seulement ses effets de bord de sécurité)', () => {
  it('nouveau mot de passe accepté au login, ancien mot de passe rejeté', async () => {
    const { app, targetId } = await buildApp()
    const testServer = await createTestServer(app)

    try {
      // 1. Login admin avec son propre mot de passe, pour obtenir un access_token cookie valide.
      const adminLogin = await supertest(testServer.server)
        .post('/api/auth/login')
        .send({ username: 'admin', password: 'AdminPassword1!' })
      expect(adminLogin.status).toBe(200)
      const adminCookie = (adminLogin.headers['set-cookie'] as unknown as string[]).find(c => c.startsWith('access_token='))
      expect(adminCookie).toBeDefined()

      // 2. L'admin change le mot de passe de target-user (ancien : OldPasswordA1!, nouveau : NewPasswordB2!).
      const putRes = await supertest(testServer.server)
        .put(`/api/admin/users/${targetId}`)
        .set('Cookie', adminCookie!)
        .send({ password: 'NewPasswordB2!' })
      expect(putRes.status).toBe(200)

      // 3. Login de target-user avec le NOUVEAU mot de passe → doit réussir.
      const loginWithNew = await supertest(testServer.server)
        .post('/api/auth/login')
        .send({ username: 'target-user', password: 'NewPasswordB2!' })
      expect(loginWithNew.status).toBe(200)
      expect(loginWithNew.body.user.username).toBe('target-user')

      // 4. Login de target-user avec l'ANCIEN mot de passe → doit échouer (preuve que le hash a
      // bien été remplacé, pas juste un side-effect de sécurité posé à côté d'un hash inchangé).
      const loginWithOld = await supertest(testServer.server)
        .post('/api/auth/login')
        .send({ username: 'target-user', password: 'OldPasswordA1!' })
      expect(loginWithOld.status).toBe(401)
    } finally {
      await testServer.close()
    }
  })
})
