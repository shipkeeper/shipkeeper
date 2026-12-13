import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest'
import { randomUUID } from 'node:crypto'
import express from 'express'
import cookieParser from 'cookie-parser'
import supertest from 'supertest'
import { createTestServer, type TestServer } from '../helpers/testServer'

// externalTlsEnabledExplicit (backend/routes/auth.ts) drives the Operator/Admin frontend toast
// warning that EXTERNAL_TLS_ENABLED is running on its unconfigured default. It must be present on the
// real login response and absent on refresh - this file locks in that distinction, and the
// isSecure cookie flag it's built on (env.EXTERNAL_TLS_ENABLED, backend/routes/auth.ts:41).
vi.mock('../../logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn(), debug: vi.fn() },
}))

// This file only asserts on a static response field (externalTlsEnabledExplicit), set unconditionally
// from env.EXTERNAL_TLS_ENABLED_EXPLICIT - it never depends on password correctness. Stubbing out the
// real scrypt cost (N=16384, backend/services/auth.ts) keeps the login round-trip realistic
// (right password still verifies true, wrong one false) without paying for it 4x per test run.
vi.mock('../../services/auth', async importOriginal => {
  const actual = await importOriginal<typeof import('../../services/auth')>()
  return {
    ...actual,
    hashPassword: (password: string) => Promise.resolve(`plain:${password}`),
    verifyPassword: (password: string, hash: string) => Promise.resolve(hash === `plain:${password}`),
  }
})

// Serveur HTTP explicite (jamais le listen(0) implicite de supertest) - voir
// backend/__tests__/helpers/testServer.ts et notes internes.
let currentTestServer: TestServer | undefined

afterEach(async () => {
  if (currentTestServer) {
    await currentTestServer.close()
    currentTestServer = undefined
  }
})

async function buildApp(envOverrides: Record<string, unknown>) {
  vi.resetModules()
  vi.doMock('../../config/env', () => ({
    env: {
      AUTH_SECRET: 'test-secret-for-routes-32chars-min',
      AUTH_ACCESS_TOKEN_TTL: 900,
      AUTH_REFRESH_TOKEN_TTL: 28800,
      AUTH_PROXY_ENABLED: false,
      AUTH_PROXY_HEADER: 'Remote-User',
      NODE_ENV: 'test',
      DB_PATH: ':memory:',
      SETUP_TOKEN_TTL_SECONDS: 900,
      ...envOverrides,
    },
  }))

  const { runMigrations, db } = await import('../../db/client')
  await runMigrations()
  const { hashPassword } = await import('../../services/auth')

  async function createUser(username: string, role: 'admin' | 'operator' | 'viewer') {
    const userId = randomUUID()
    const now = new Date().toISOString()
    await db
      .insertInto('users')
      .values({
        id: userId,
        username,
        password_hash: await hashPassword('CorrectPassword1!'),
        role,
        created_at: now,
        updated_at: now,
        credentials_changed_at: null,
        next_attempt_at: null,
      })
      .execute()
    return userId
  }

  const { authRouter } = await import('../../routes/auth')
  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  app.use('/api/auth', authRouter)
  currentTestServer = await createTestServer(app)
  return { app: currentTestServer.server, createUser } // app est un http.Server, pas l'app Express
}

describe('POST /api/auth/login - externalTlsEnabledExplicit (toast Operator/Admin)', () => {
  beforeEach(() => {
    vi.resetModules()
  })

  it('EXTERNAL_TLS_ENABLED absent (EXTERNAL_TLS_ENABLED_EXPLICIT=false) → externalTlsEnabledExplicit=false dans la réponse de login', async () => {
    const { app, createUser } = await buildApp({ EXTERNAL_TLS_ENABLED: false, EXTERNAL_TLS_ENABLED_EXPLICIT: false })
    await createUser('admin', 'admin')

    const res = await supertest(app).post('/api/auth/login').send({ username: 'admin', password: 'CorrectPassword1!' })

    expect(res.status).toBe(200)
    expect(res.body.externalTlsEnabledExplicit).toBe(false)
  })

  it('EXTERNAL_TLS_ENABLED explicitement "true" → externalTlsEnabledExplicit=true dans la réponse de login', async () => {
    const { app, createUser } = await buildApp({ EXTERNAL_TLS_ENABLED: true, EXTERNAL_TLS_ENABLED_EXPLICIT: true })
    await createUser('admin', 'admin')

    const res = await supertest(app).post('/api/auth/login').send({ username: 'admin', password: 'CorrectPassword1!' })

    expect(res.status).toBe(200)
    expect(res.body.externalTlsEnabledExplicit).toBe(true)
  })

  it('EXTERNAL_TLS_ENABLED explicitement "false" → externalTlsEnabledExplicit=true (la valeur importe peu, seule la présence compte)', async () => {
    const { app, createUser } = await buildApp({ EXTERNAL_TLS_ENABLED: false, EXTERNAL_TLS_ENABLED_EXPLICIT: true })
    await createUser('admin', 'admin')

    const res = await supertest(app).post('/api/auth/login').send({ username: 'admin', password: 'CorrectPassword1!' })

    expect(res.status).toBe(200)
    expect(res.body.externalTlsEnabledExplicit).toBe(true)
  })
})

describe('POST /api/auth/refresh - jamais de externalTlsEnabledExplicit (pas de toast sur le refresh silencieux)', () => {
  beforeEach(() => {
    vi.resetModules()
  })

  it('refresh token valide, EXTERNAL_TLS_ENABLED absent → réponse sans externalTlsEnabledExplicit', async () => {
    const { app, createUser } = await buildApp({ EXTERNAL_TLS_ENABLED: false, EXTERNAL_TLS_ENABLED_EXPLICIT: false })
    await createUser('admin', 'admin')

    const agent = supertest.agent(app)
    const loginRes = await agent.post('/api/auth/login').send({ username: 'admin', password: 'CorrectPassword1!' })
    expect(loginRes.body.externalTlsEnabledExplicit).toBe(false)

    const refreshRes = await agent.post('/api/auth/refresh')
    expect(refreshRes.status).toBe(200)
    expect('externalTlsEnabledExplicit' in refreshRes.body).toBe(false)
  })
})
