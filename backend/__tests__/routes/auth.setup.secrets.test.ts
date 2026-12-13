import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest'
import express from 'express'
import cookieParser from 'cookie-parser'
import supertest from 'supertest'
import { scryptSync } from 'node:crypto'
import { createTestServer, type TestServer } from '../helpers/testServer'

// Installation : valeurs canari pour le mot de passe et le jeton, cherchées dans tout ce qui sort du serveur :
// arguments du logger (avant toute redaction Pino), console, stderr, réponses HTTP, base. Seule exception voulue :
// la ligne du jeton au démarrage, son canal de remise. Les corps JSON mal formés sont couverts au niveau de
// createApp() (index.bodyParserErrors.test.ts).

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
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn(), debug: vi.fn(), trace: vi.fn() },
}))

const PASSWORD = 'CanaryPassw0rd-7f3a'
const SHORT_PASSWORD = 'Cnry7x!' // 7 caractères : refusé par setupSchema (min 8)

let server: TestServer | undefined
let stderrWrites: string[]
let consoleCalls: unknown[][]

afterEach(async () => {
  if (server) { await server.close(); server = undefined }
  vi.restoreAllMocks()
})

beforeEach(() => {
  stderrWrites = []
  consoleCalls = []
  const realWrite = process.stderr.write.bind(process.stderr)
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
    stderrWrites.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString())
    return realWrite(chunk)
  })
  for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { consoleCalls.push(args) })
  }
})

async function buildApp() {
  vi.resetModules()
  const { runMigrations, db } = await import('../../db/client')
  await runMigrations()
  const { logger } = await import('../../logger')
  for (const fn of Object.values(logger)) (fn as ReturnType<typeof vi.fn>).mockClear()
  const { initSetupToken } = await import('../../services/setupToken')
  await initSetupToken()
  const infoCalls = (logger.info as ReturnType<typeof vi.fn>).mock.calls as unknown as [unknown, string][]
  const tokenLine = infoCalls.find(args => typeof args[1] === 'string' && args[1].includes('Token: '))
  const token = /Token: ([0-9a-f]{64})/.exec(tokenLine?.[1] ?? '')?.[1]
  if (!token) throw new Error('jeton introuvable')
  // Appels du logger APRÈS le démarrage : la ligne du jeton (canal de remise voulu) est mise de côté.
  for (const fn of Object.values(logger)) (fn as ReturnType<typeof vi.fn>).mockClear()
  const { authRouter } = await import('../../routes/auth')
  const app = express()
  app.set('env', 'production')
  app.use(express.json())
  app.use(cookieParser())
  app.use('/api/auth', authRouter)
  server = await createTestServer(app)
  const loggerDump = () => JSON.stringify(Object.values(logger).map(fn => (fn as ReturnType<typeof vi.fn>).mock.calls))
  return { http: supertest(server.server), db, token, loggerDump }
}

function expectNowhere(secret: string, ctx: { loggerDump: () => string }, responses: supertest.Response[]) {
  expect(ctx.loggerDump()).not.toContain(secret)
  expect(JSON.stringify(consoleCalls)).not.toContain(secret)
  expect(stderrWrites.join('')).not.toContain(secret)
  for (const res of responses) {
    expect(res.text).not.toContain(secret)
    expect(JSON.stringify(res.headers)).not.toContain(secret)
  }
}

describe('POST /api/auth/setup : secrets canari', () => {
  it('journal de démarrage : chemin exact /setup?token=<jeton>, une seule ligne, niveau info', async () => {
    vi.resetModules()
    const { runMigrations } = await import('../../db/client')
    await runMigrations()
    const { logger } = await import('../../logger')
    for (const fn of Object.values(logger)) (fn as ReturnType<typeof vi.fn>).mockClear()
    const { initSetupToken } = await import('../../services/setupToken')
    await initSetupToken()
    const calls = (logger.info as ReturnType<typeof vi.fn>).mock.calls as unknown as [unknown, string][]
    expect(calls).toHaveLength(1)
    const token = /Token: ([0-9a-f]{64})/.exec(calls[0][1])?.[1]
    expect(token).toBeDefined()
    expect(calls[0][1]).toContain(`/setup?token=${token ?? ''}`)
  })

  it('jeton vide (ce qu\'envoyait le frontend avant le correctif du 2026-12-03) : 400 Validation failed sur token', async () => {
    const ctx = await buildApp()
    const res = await ctx.http.post('/api/auth/setup').send({ username: 'admin', password: PASSWORD, token: '' })
    expect(res.status).toBe(400)
    expect(res.body).toEqual({ error: 'Validation failed', issues: [{ path: ['token'], message: 'String must contain at least 1 character(s)' }] })
    expectNowhere(PASSWORD, ctx, [res])
  })

  it('succès : ni mot de passe ni jeton dans la réponse ni les journaux ; base = haché scrypt salé, jamais le clair', async () => {
    const ctx = await buildApp()
    const res = await ctx.http.post('/api/auth/setup').send({ username: 'admin', password: PASSWORD, token: ctx.token })
    expect(res.status).toBe(200)
    expectNowhere(PASSWORD, ctx, [res])
    expectNowhere(ctx.token, ctx, [res])

    const rows = await ctx.db.selectFrom('users').selectAll().execute()
    expect(rows).toHaveLength(1)
    expect(JSON.stringify(rows)).not.toContain(PASSWORD)
    const [algo, n, r, p, salt, derived] = rows[0].password_hash.split('$')
    expect([algo, n, r, p]).toEqual(['scrypt', '16384', '8', '5'])
    expect(salt).toMatch(/^[0-9a-f]{32}$/)
    expect(derived).toMatch(/^[0-9a-f]{128}$/)
    // Paramètres réels (T9) : scrypt N=16384, r=8, p=5, 64 octets, sel de 16 octets.
    expect(scryptSync(PASSWORD, salt ?? '', 64, { N: 16384, r: 8, p: 5 }).toString('hex')).toBe(derived)
    const prefs = await ctx.db.selectFrom('preferences').selectAll().execute()
    expect(JSON.stringify(prefs)).not.toContain(ctx.token)
  })

  it('erreurs de validation Zod (mot de passe trop court, jeton de mauvais type, nom trop long) : canari absent des réponses et journaux', async () => {
    const ctx = await buildApp()
    const responses = [
      await ctx.http.post('/api/auth/setup').send({ username: 'admin', password: SHORT_PASSWORD, token: ctx.token }),
      await ctx.http.post('/api/auth/setup').send({ username: 'admin', password: PASSWORD, token: 12345 }),
      await ctx.http.post('/api/auth/setup').send({ username: 'a'.repeat(65), password: PASSWORD, token: ctx.token }),
      await ctx.http.post('/api/auth/setup').send({ username: 'admin', password: { nested: PASSWORD }, token: ctx.token }),
    ]
    for (const res of responses) expect(res.status).toBe(400)
    expectNowhere(SHORT_PASSWORD, ctx, responses)
    expectNowhere(PASSWORD, ctx, responses)
    expectNowhere(ctx.token, ctx, responses)
  })

  it('jeton faux (401) puis rejoué après succès (401) : canari absent', async () => {
    const ctx = await buildApp()
    const wrong = await ctx.http.post('/api/auth/setup').send({ username: 'admin', password: PASSWORD, token: 'ab'.repeat(32) })
    const ok = await ctx.http.post('/api/auth/setup').send({ username: 'admin', password: PASSWORD, token: ctx.token })
    const replay = await ctx.http.post('/api/auth/setup').send({ username: 'admin2', password: PASSWORD, token: ctx.token })
    expect([wrong.status, ok.status, replay.status]).toEqual([401, 200, 401])
    expectNowhere(PASSWORD, ctx, [wrong, ok, replay])
    expectNowhere(ctx.token, ctx, [wrong, ok, replay])
  })
})
