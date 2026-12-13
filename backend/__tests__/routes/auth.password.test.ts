import { vi, describe, it, expect, afterEach } from 'vitest'
import { randomUUID } from 'node:crypto'
import type http from 'node:http'
import express from 'express'
import cookieParser from 'cookie-parser'
import supertest from 'supertest'
import { createTestServer, type TestServer } from '../helpers/testServer'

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

const loggerWarn = vi.fn()
vi.mock('../../logger', () => ({
  logger: {
    info: vi.fn(),
    warn: loggerWarn,
    error: vi.fn(),
    fatal: vi.fn(),
    debug: vi.fn(),
  },
}))

// Serveur HTTP explicite (jamais le listen(0) implicite de supertest) - voir
// backend/__tests__/helpers/testServer.ts et notes internes.
let currentTestServer: TestServer | undefined

afterEach(async () => {
  if (currentTestServer) {
    await currentTestServer.close()
    currentTestServer = undefined
  }
})

async function buildApp(opts: { withRateLimiter?: boolean } = {}) {
  vi.resetModules()
  loggerWarn.mockClear()
  const { runMigrations, db } = await import('../../db/client')
  await runMigrations()
  const { hashPassword } = await import('../../services/auth')
  const now = new Date().toISOString()
  const userId = randomUUID()
  await db
    .insertInto('users')
    .values({
      id: userId,
      username: 'user1',
      password_hash: await hashPassword('CurrentPassword1!'),
      role: 'viewer',
      created_at: now,
      updated_at: now,
      credentials_changed_at: null,
      next_attempt_at: null,
    })
    .execute()

  const { authRouter } = await import('../../routes/auth')
  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  if (opts.withRateLimiter) {
    const { authLimiter } = await import('../../middleware/rateLimit')
    app.use('/api/auth/password', authLimiter)
  }
  app.use('/api/auth', authRouter)
  currentTestServer = await createTestServer(app)
  return { app: currentTestServer.server, db, userId } // app est un http.Server, pas l'app Express
}

async function login(app: http.Server) {
  const res = await supertest(app)
    .post('/api/auth/login')
    .send({ username: 'user1', password: 'CurrentPassword1!' })
  expect(res.status).toBe(200)
  const cookies = res.headers['set-cookie'] as unknown as string[]
  const accessCookie = cookies.find(c => c.startsWith('access_token='))!
  const refreshCookie = cookies.find(c => c.startsWith('refresh_token='))!
  return { accessCookie, refreshCookie, cookieHeader: `${accessCookie.split(';')[0]}; ${refreshCookie.split(';')[0]}` }
}

describe('POST /api/auth/password', () => {
  it('ancien mot de passe incorrect → 401 générique, aucune écriture DB, log Pino présent', async () => {
    const { app, db, userId } = await buildApp()
    const { cookieHeader } = await login(app)
    const before = await db.selectFrom('users').select('password_hash').where('id', '=', userId).executeTakeFirstOrThrow()

    const res = await supertest(app)
      .post('/api/auth/password')
      .set('Cookie', cookieHeader)
      .send({ currentPassword: 'WrongPassword!', newPassword: 'NewPassword123!' })

    expect(res.status).toBe(401)
    expect(res.body).toEqual({ error: 'Unauthorized' })
    const after = await db.selectFrom('users').select('password_hash').where('id', '=', userId).executeTakeFirstOrThrow()
    expect(after.password_hash).toBe(before.password_hash)
    expect(loggerWarn).toHaveBeenCalled()
  })

  it('nouveau mot de passe < 8 caractères → 400 Zod', async () => {
    const { app } = await buildApp()
    const { cookieHeader } = await login(app)

    const res = await supertest(app)
      .post('/api/auth/password')
      .set('Cookie', cookieHeader)
      .send({ currentPassword: 'CurrentPassword1!', newPassword: 'short' })

    expect(res.status).toBe(400)
  })

  it('flux complet réussi → password_hash mis à jour, credentials_changed_at écrit, toutes les sessions révoquées (y compris la session courante), cookies auth clearés', async () => {
    const { app, db, userId } = await buildApp()
    const { cookieHeader, refreshCookie } = await login(app)

    const sessionsBefore = await db.selectFrom('user_sessions').select(['id', 'revoked_at']).where('user_id', '=', userId).execute()
    expect(sessionsBefore).toHaveLength(1)
    expect(sessionsBefore[0].revoked_at).toBeNull()

    const res = await supertest(app)
      .post('/api/auth/password')
      .set('Cookie', cookieHeader)
      .send({ currentPassword: 'CurrentPassword1!', newPassword: 'NewPassword123!' })

    expect(res.status).toBe(200)
    expect(res.body).toEqual({ success: true })

    // Cookies clearés dans la réponse (maxAge: 0 → Set-Cookie avec Expires dans le passé / Max-Age=0)
    const setCookies = res.headers['set-cookie'] as unknown as string[]
    const clearedAccess = setCookies.find(c => c.startsWith('access_token='))!
    const clearedRefresh = setCookies.find(c => c.startsWith('refresh_token='))!
    expect(clearedAccess).toMatch(/access_token=;/)
    expect(clearedRefresh).toMatch(/refresh_token=;/)

    const user = await db.selectFrom('users').select(['password_hash', 'credentials_changed_at']).where('id', '=', userId).executeTakeFirstOrThrow()
    expect(typeof user.credentials_changed_at).toBe('number')

    const sessionsAfter = await db.selectFrom('user_sessions').select(['id', 'revoked_at']).where('user_id', '=', userId).execute()
    expect(sessionsAfter).toHaveLength(1)
    expect(sessionsAfter[0].revoked_at).not.toBeNull()

    // La session courante (celle utilisée pour authentifier cette requête) est bien incluse -
    // pas d'exception, décision produit actée. Vérifié en confirmant que le refresh_token de
    // cette session précise ne fonctionne plus.
    void refreshCookie
    const refreshRes = await supertest(app).post('/api/auth/refresh').set('Cookie', refreshCookie)
    expect(refreshRes.status).toBe(401)

    // Nouveau mot de passe fonctionne, ancien non.
    const loginNew = await supertest(app).post('/api/auth/login').send({ username: 'user1', password: 'NewPassword123!' })
    expect(loginNew.status).toBe(200)
    const loginOld = await supertest(app).post('/api/auth/login').send({ username: 'user1', password: 'CurrentPassword1!' })
    expect(loginOld.status).toBe(401)
  })

  // Décision produit assumée, pas un oubli de validation (cf. commentaire dans routes/auth.ts) :
  // ce endpoint reste un mécanisme légitime de déconnexion forcée globale même sans changer de
  // mot de passe.
  it('nouveau mot de passe identique à l\'ancien → accepté', async () => {
    const { app } = await buildApp()
    const { cookieHeader } = await login(app)

    const res = await supertest(app)
      .post('/api/auth/password')
      .set('Cookie', cookieHeader)
      .send({ currentPassword: 'CurrentPassword1!', newPassword: 'CurrentPassword1!' })

    expect(res.status).toBe(200)
  })

  it('sans authentification → 401', async () => {
    const { app } = await buildApp()
    const res = await supertest(app)
      .post('/api/auth/password')
      .send({ currentPassword: 'CurrentPassword1!', newPassword: 'NewPassword123!' })
    expect(res.status).toBe(401)
  })

  // Dix vérifications scrypt complètes (p=5 depuis T9) avant le refus du limiteur : le délai par défaut de 5 s ne
  // suffit pas sous la charge de la suite complète.
  it('dépassement du seuil authLimiter → 429', async () => {
    const { app } = await buildApp({ withRateLimiter: true })
    const { cookieHeader } = await login(app)

    let lastStatus = 0
    for (let i = 0; i < 11; i++) {
      const res = await supertest(app)
        .post('/api/auth/password')
        .set('Cookie', cookieHeader)
        .send({ currentPassword: 'WrongPassword!', newPassword: 'NewPassword123!' })
      lastStatus = res.status
    }
    expect(lastStatus).toBe(429)
  }, 30_000)
})
