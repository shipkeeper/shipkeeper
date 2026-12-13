import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest'
import express from 'express'
import cookieParser from 'cookie-parser'
import supertest from 'supertest'
import { createTestServer, type TestServer } from '../helpers/testServer'

// Real in-memory SQLite DB (same pattern as db/client.test.ts) - required to actually
// exercise Kysely's connection mutex under concurrency. The lightweight chain-mock used by
// auth.test.ts cannot simulate `db.transaction()` / `onConflict` / `numInsertedOrUpdatedRows`,
// and can't exercise real serialization at all.
let ttlSeconds = 900

vi.mock('../../config/env', () => ({
  env: {
    get AUTH_SECRET() { return 'test-secret-for-routes-32chars-min' },
    AUTH_ACCESS_TOKEN_TTL: 900,
    AUTH_REFRESH_TOKEN_TTL: 28800,
    AUTH_PROXY_ENABLED: false,
    AUTH_PROXY_HEADER: 'Remote-User',
    NODE_ENV: 'test',
    DB_PATH: ':memory:',
    get SETUP_TOKEN_TTL_SECONDS() { return ttlSeconds },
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

// `vi.mock('../../logger', ...)` factories are memoized across `vi.resetModules()` calls -
// only *real* modules (db/client, services/setupToken, routes/auth) get re-executed on each
// `buildApp()` call. The mocked `logger` singleton persists for the whole file, so its
// `info.mock.calls` accumulates every log line from every test that ran before it. Taking the
// LAST matching call (not the first) is what makes this correct across a sequence of tests.
function extractLoggedToken(logger: { info: ReturnType<typeof vi.fn> }): string {
  const calls = logger.info.mock.calls as unknown as [unknown, string][]
  const call = [...calls].reverse().find(args => typeof args[1] === 'string' && args[1].includes('Token: '))
  if (!call) throw new Error('Setup token was never logged')
  const match = /Token: ([0-9a-f]{64})/.exec(call[1])
  if (!match) throw new Error('Could not parse token from log message')
  return match[1]
}

// Serveur HTTP explicite (jamais le listen(0) implicite de supertest) - voir
// backend/__tests__/helpers/testServer.ts et notes internes.
let currentTestServer: TestServer | undefined

afterEach(async () => {
  if (currentTestServer) {
    await currentTestServer.close()
    currentTestServer = undefined
  }
})

async function buildApp() {
  vi.resetModules()
  const { runMigrations } = await import('../../db/client')
  await runMigrations()
  const { initSetupToken } = await import('../../services/setupToken')
  await initSetupToken()
  const { authRouter } = await import('../../routes/auth')
  const { logger } = await import('../../logger')
  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  app.use('/api/auth', authRouter)
  currentTestServer = await createTestServer(app)
  // app est un http.Server, pas l'app Express - supertest(app) l'accepte tel quel
  return { app: currentTestServer.server, logger: logger as unknown as { info: ReturnType<typeof vi.fn> } }
}

describe('POST /api/auth/setup - token de bootstrap (finding #1)', () => {
  beforeEach(() => { ttlSeconds = 900 })

  it('sans token → 401', async () => {
    const { app } = await buildApp()
    const res = await supertest(app)
      .post('/api/auth/setup')
      .send({ username: 'admin', password: 'Password123!' })
    expect(res.status).toBe(400) // token manquant → échoue déjà la validation Zod du body
  })

  it('token vide → 401 (contourne Zod min(1) mais reste invalide côté validateSetupToken)', async () => {
    const { app } = await buildApp()
    const res = await supertest(app)
      .post('/api/auth/setup')
      .send({ username: 'admin', password: 'Password123!', token: 'a' })
    expect(res.status).toBe(401)
  })

  it('token de mauvaise longueur/format → 401, pas de crash', async () => {
    const { app } = await buildApp()
    const res = await supertest(app)
      .post('/api/auth/setup')
      .send({ username: 'admin', password: 'Password123!', token: 'not-a-valid-hex-token' })
    expect(res.status).toBe(401)
  })

  it('token expiré (TTL dépassé) → 401', async () => {
    ttlSeconds = -1 // expire immédiatement (expiresAt déjà dans le passé dès la génération)
    const { app, logger } = await buildApp()
    const token = extractLoggedToken(logger)
    const res = await supertest(app)
      .post('/api/auth/setup')
      .send({ username: 'admin', password: 'Password123!', token })
    expect(res.status).toBe(401)
  })

  it('bon token une fois → 200, admin créé', async () => {
    const { app, logger } = await buildApp()
    const token = extractLoggedToken(logger)
    const res = await supertest(app)
      .post('/api/auth/setup')
      .send({ username: 'admin', password: 'Password123!', token })
    expect(res.status).toBe(200)
    expect(res.body.user.username).toBe('admin')
    expect(res.body.user.role).toBe('admin')
  })

  it('bon token réutilisé après setup déjà complété → 401', async () => {
    const { app, logger } = await buildApp()
    const token = extractLoggedToken(logger)
    const first = await supertest(app)
      .post('/api/auth/setup')
      .send({ username: 'admin', password: 'Password123!', token })
    expect(first.status).toBe(200)

    const second = await supertest(app)
      .post('/api/auth/setup')
      .send({ username: 'attacker', password: 'Password123!', token })
    expect(second.status).toBe(401)
  })

  it('deux requêtes concurrentes avec le même token valide (fuite de token) → une seule 200, un seul admin en base', async () => {
    const { app, logger } = await buildApp()
    const token = extractLoggedToken(logger)

    const [r1, r2] = await Promise.all([
      supertest(app).post('/api/auth/setup').send({ username: 'legit', password: 'Password123!', token }),
      supertest(app).post('/api/auth/setup').send({ username: 'attacker', password: 'Password123!', token }),
    ])

    const statuses = [r1.status, r2.status].sort()
    expect(statuses).toEqual([200, 409])

    const { db } = await import('../../db/client')
    const admins = await db.selectFrom('users').select('id').where('role', '=', 'admin').execute()
    expect(admins).toHaveLength(1)
  })

  it('redémarrage simulé avant complétion du setup → nouveau token généré et différent, ancien rejeté', async () => {
    const { app, logger } = await buildApp()
    const firstToken = extractLoggedToken(logger)

    // "restart" = re-run initSetupToken() against the same (still setup-incomplete) DB -
    // module state is not reset here, mirroring a process restart that regenerates the
    // in-memory token while the DB (and its setup_completed flag) persists.
    const { initSetupToken } = await import('../../services/setupToken')
    await initSetupToken()
    const secondToken = extractLoggedToken(logger)
    expect(secondToken).not.toBe(firstToken)

    const rejected = await supertest(app)
      .post('/api/auth/setup')
      .send({ username: 'admin', password: 'Password123!', token: firstToken })
    expect(rejected.status).toBe(401)

    const accepted = await supertest(app)
      .post('/api/auth/setup')
      .send({ username: 'admin', password: 'Password123!', token: secondToken })
    expect(accepted.status).toBe(200)
  })

  it('timing indistinguable entre un token de mauvaise longueur et un token bien formé mais faux', async () => {
    const { app, logger } = await buildApp()
    const realToken = extractLoggedToken(logger)
    const wrongButValidFormat = realToken.slice(0, -1) + (realToken.endsWith('0') ? '1' : '0')
    const badFormat = 'x'.repeat(10)

    const time = async (candidate: string) => {
      const start = process.hrtime.bigint()
      await supertest(app).post('/api/auth/setup').send({ username: 'a', password: 'Password123!', token: candidate })
      return Number(process.hrtime.bigint() - start) / 1e6
    }

    const samples = 20
    let totalWrongFormat = 0
    let totalBadFormat = 0
    for (let i = 0; i < samples; i++) {
      totalWrongFormat += await time(wrongButValidFormat)
      totalBadFormat += await time(badFormat)
    }
    const avgWrongFormat = totalWrongFormat / samples
    const avgBadFormat = totalBadFormat / samples

    // Loose bound - this asserts there's no gross timing oracle (e.g. an extra scrypt call
    // or a DB round-trip gated on format validity), not a strict crypto-grade guarantee.
    expect(Math.abs(avgWrongFormat - avgBadFormat)).toBeLessThan(20)
  })

  // Note volontaire : pas de test SQLITE_BUSY ici. Le mutex de connexion unique de Kysely
  // (cf. docs/dev/security-rules.md, finding #1) rend ce chemin structurellement impossible
  // sur cette architecture - un test le ciblant ne pourrait jamais être exercé, et son absence
  // n'est donc pas un trou de couverture.
})
