import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import request from 'supertest'
import { Router } from 'express'
import net from 'node:net'
import type { AddressInfo } from 'node:net'
import { createTestServer, type TestServer } from './helpers/testServer'
import { logger } from '../logger'

// Erreurs de l'analyseur de corps (express.json) et erreurs non gérées des routes, sur la VRAIE factory createApp().
// Régression du 2026-12-03 : sans gestionnaire d'erreurs, celui d'Express (finalhandler) écrivait err.stack en
// console (stderr, donc docker logs), hors de Pino ; pour un corps JSON mal formé, le message de V8 cite le texte
// fautif (« Unexpected token 'C', ..."password":CanaryPass"... is not valid JSON »). Env Express 'production',
// comme l'image (en 'test', finalhandler n'écrit rien). Mocks : mêmes principes que index.integration.test.ts.

vi.mock('../config/env', () => ({
  env: {
    NODE_ENV: 'test',
    ALLOWED_ORIGINS: undefined,
    AUTH_SECRET: 'test-secret-for-index-integration'.padEnd(64, '-'),
    AUTH_PROXY_ENABLED: false,
    AUTH_PROXY_HEADER: 'Remote-User',
    trustedIpRanges: [],
  },
}))

vi.mock('../logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}))

// requireAuth() (non mocké) touche db/client uniquement quand un token est présent -
// tous les cas ci-dessous envoient des requêtes SANS token, donc le stub ci-dessous n'est
// jamais exercé. Il existe pour empêcher l'import réel d'ouvrir un fichier SQLite
// (db/client.ts crée une vraie connexion better-sqlite3 au chargement du module) et pour
// faire échouer runMigrations() tôt, avant que main() n'atteigne createApp()/app.listen().
vi.mock('../db/client', () => ({
  db: {
    selectFrom: vi.fn().mockReturnValue({
      select: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          executeTakeFirst: vi.fn().mockResolvedValue(undefined),
        }),
      }),
    }),
  },
  runMigrations: vi.fn().mockRejectedValue(new Error('migration boom - intentionnel, voir commentaire en tête de fichier')),
}))

vi.mock('../db/backup', () => ({
  backupDatabaseBeforeMigration: vi.fn(),
}))

vi.mock('../services/portainerStatus', () => ({
  refreshPortainerStatus: vi.fn(),
  startPortainerStatusMonitor: vi.fn(),
  getPortainerStatusResponse: vi.fn(),
}))

vi.mock('../services/deployQueue', () => ({
  initDeployQueue: vi.fn(),
}))

vi.mock('../services/scheduler', () => ({
  initScheduler: vi.fn(),
}))

vi.mock('../services/staleRecheck', () => ({
  initStaleRecheckCron: vi.fn(),
}))

vi.mock('../middleware/rateLimit', () => ({
  authLimiter: (_req: unknown, _res: unknown, next: () => void) => next(),
  apiLimiter: (_req: unknown, _res: unknown, next: () => void) => next(),
  TRUST_PROXY: ['loopback', 'linklocal', 'uniquelocal'],
}))

// Routes réelles inutiles ici : l'analyseur de corps échoue avant elles. /boom simule une erreur non gérée d'une
// route asynchrone (asyncRoute → next(err)), corps de requête canari compris.
vi.mock('../routes/auth', async () => {
  const { Router: R } = await import('express')
  const router = R()
  for (const path of ['/login', '/password', '/setup']) router.post(path, (_req, res) => { res.json({ ok: true }) })
  router.post('/boom', (_req, _res, next) => { next(new Error('boom')) })
  return { authRouter: router }
})
function stub() { return Router() }
vi.mock('../routes/health', () => ({ healthRouter: stub() }))
vi.mock('../routes/publicConfig', () => ({ publicConfigRouter: stub() }))
vi.mock('../routes/admin', () => ({ adminRouter: stub() }))
vi.mock('../routes/environments', () => ({ environmentsRouter: stub() }))
vi.mock('../routes/stacks', () => ({ stacksRouter: stub() }))
vi.mock('../routes/images', () => ({ imagesRouter: stub() }))
vi.mock('../routes/jobs', () => ({ jobsRouter: stub() }))
vi.mock('../routes/settings', () => ({ settingsRouter: stub() }))
vi.mock('../routes/logs', () => ({ logsRouter: stub() }))
vi.mock('../routes/scan', () => ({ scanRouter: stub() }))

const PASSWORD = 'CanaryPassw0rd-7f3a'
const TOKEN = 'cafe'.repeat(16)

let server: TestServer | undefined
let consoleCalls: unknown[][]
let stderrWrites: string[]

beforeEach(async () => {
  vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)
  consoleCalls = []
  stderrWrites = []
  for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { consoleCalls.push(args) })
  }
  const realWrite = process.stderr.write.bind(process.stderr)
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
    stderrWrites.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString())
    return realWrite(chunk)
  })
  vi.stubEnv('NODE_ENV', 'production')
  const { createApp } = await import('../index')
  server = await createTestServer(createApp())
  // Démarrage (main() échoue volontairement, voir index.integration.test.ts) : ses appels ne comptent pas.
  vi.mocked(logger.fatal).mockClear()
  vi.mocked(logger.error).mockClear()
  vi.mocked(logger.warn).mockClear()
  vi.mocked(logger.info).mockClear()
})

afterEach(async () => {
  if (server) { await server.close(); server = undefined }
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

// Le gestionnaire par défaut d'Express journalise par defer (setImmediate), après l'envoi de la réponse.
async function settle() {
  await new Promise(resolve => setImmediate(resolve))
}

function loggerDump(): string {
  return JSON.stringify([logger.info, logger.warn, logger.error, logger.fatal].map(fn => vi.mocked(fn).mock.calls))
}

function expectNowhere(secret: string, res: request.Response) {
  expect(JSON.stringify(consoleCalls)).not.toContain(secret)
  expect(stderrWrites.join('')).not.toContain(secret)
  expect(loggerDump()).not.toContain(secret)
  expect(res.text).not.toContain(secret)
}

describe('createApp() : erreurs de l\'analyseur de corps, secrets canari', () => {
  it.each(['/api/auth/login', '/api/auth/password', '/api/auth/setup'])(
    'POST %s, mot de passe non cité (variable shell non citée) : 400 JSON, ni console ni pile, journal Pino type et statut seuls',
    async (path) => {
      const raw = `{"username":"admin","password":${PASSWORD},"currentPassword":${PASSWORD},"token":"${TOKEN}"}`
      const res = await request(server!.server).post(path).set('Content-Type', 'application/json').send(raw)
      await settle()

      expectNowhere(PASSWORD.slice(0, 10), res)
      expectNowhere(TOKEN, res)
      expect(consoleCalls).toEqual([])
      expect(res.status).toBe(400)
      expect(res.body).toEqual({ error: 'Invalid request body' })
      expect(vi.mocked(logger.warn).mock.calls).toEqual([[{ type: 'entity.parse.failed', status: 400 }, 'Request body rejected']])
      expect(loggerDump()).not.toMatch(/SyntaxError|JSON\.parse|is not valid JSON/)
    },
  )

  it('corps trop gros (limite de express.json) contenant le canari : 413 JSON, journal Pino type et statut seuls', async () => {
    const raw = JSON.stringify({ username: 'admin', password: PASSWORD, padding: 'x'.repeat(200_000) })
    const res = await request(server!.server).post('/api/auth/login').set('Content-Type', 'application/json').send(raw)
    await settle()

    expectNowhere(PASSWORD, res)
    expect(consoleCalls).toEqual([])
    expect(res.status).toBe(413)
    expect(res.body).toEqual({ error: 'Request body too large' })
    expect(vi.mocked(logger.warn).mock.calls).toEqual([[{ type: 'entity.too.large', status: 413 }, 'Request body rejected']])
  })

  // Statut d'origine (body-parser 1.20 lib/read.js, lib/types/json.js) : jamais un 500.
  it('charset non pris en charge (charset.unsupported) : 415, journal Pino type et statut seuls', async () => {
    const raw = JSON.stringify({ username: 'admin', password: PASSWORD })
    const res = await request(server!.server).post('/api/auth/login').set('Content-Type', 'application/json; charset=x-canary').send(raw)
    await settle()

    expectNowhere(PASSWORD, res)
    expect(consoleCalls).toEqual([])
    expect(res.status).toBe(415)
    expect(res.body).toEqual({ error: 'Unsupported request body encoding' })
    expect(vi.mocked(logger.warn).mock.calls).toEqual([[{ type: 'charset.unsupported', status: 415 }, 'Request body rejected']])
    expect(vi.mocked(logger.error)).not.toHaveBeenCalled()
  })

  it('encodage de contenu non pris en charge (encoding.unsupported) : 415, journal Pino type et statut seuls', async () => {
    const raw = JSON.stringify({ username: 'admin', password: PASSWORD })
    const res = await request(server!.server).post('/api/auth/login')
      .set('Content-Type', 'application/json').set('Content-Encoding', 'x-canary').send(raw)
    await settle()

    expectNowhere(PASSWORD, res)
    expect(consoleCalls).toEqual([])
    expect(res.status).toBe(415)
    expect(res.body).toEqual({ error: 'Unsupported request body encoding' })
    expect(vi.mocked(logger.warn).mock.calls).toEqual([[{ type: 'encoding.unsupported', status: 415 }, 'Request body rejected']])
    expect(vi.mocked(logger.error)).not.toHaveBeenCalled()
  })

  it('client qui coupe pendant l\'envoi du corps (request.aborted) : journal Pino type et statut (400) seuls, ni console ni pile', async () => {
    const { port } = server!.server.address() as AddressInfo
    const partial = `{"username":"admin","password":"${PASSWORD}`
    await new Promise<void>((resolve, reject) => {
      const socket = net.connect(port, '127.0.0.1', () => {
        socket.write(
          'POST /api/auth/login HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\n'
          + `Content-Length: 1000\r\n\r\n${partial}`,
          () => { setTimeout(() => { socket.destroy(); resolve() }, 50) },
        )
      })
      socket.on('error', reject)
    })
    await vi.waitFor(() => { expect(vi.mocked(logger.warn)).toHaveBeenCalled() })
    await settle()

    expect(JSON.stringify(consoleCalls)).not.toContain(PASSWORD)
    expect(stderrWrites.join('')).not.toContain(PASSWORD)
    expect(loggerDump()).not.toContain(PASSWORD)
    expect(consoleCalls).toEqual([])
    expect(vi.mocked(logger.warn).mock.calls).toEqual([[{ type: 'request.aborted', status: 400 }, 'Request body rejected']])
    expect(vi.mocked(logger.error)).not.toHaveBeenCalled()
  })

  it('erreur non gérée d\'une route : 500 JSON, journal Pino par describeError, sans corps de requête ni console', async () => {
    const res = await request(server!.server).post('/api/auth/boom?token=' + TOKEN).send({ password: PASSWORD })
    await settle()

    expectNowhere(PASSWORD, res)
    expectNowhere(TOKEN, res)
    expect(consoleCalls).toEqual([])
    expect(res.status).toBe(500)
    expect(res.body).toEqual({ error: 'Internal server error' })
    expect(vi.mocked(logger.error).mock.calls).toEqual([
      [{ method: 'POST', path: '/api/auth/boom', cause: [{ name: 'Error', message: 'boom' }] }, 'Unhandled request error'],
    ])
  })
})
