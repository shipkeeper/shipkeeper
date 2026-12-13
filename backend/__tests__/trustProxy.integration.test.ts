import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest'
import http from 'node:http'
import request from 'supertest'
import { Router } from 'express'
import ipaddr from 'ipaddr.js'

// Limite de débit derrière un proxy (V1, T7) : vraie factory createApp(), vrais limiteurs
// (middleware/rateLimit.ts), vrai requireAuth en mode proxy. Seule l'adresse du pair TCP est imposée, par le
// serveur de test : supertest se connecte toujours depuis 127.0.0.1, l'en-tête x-test-peer (retiré avant
// l'application) dit quelle adresse le socket doit porter.

const PROXY_SECRET = 'p'.repeat(64)

vi.mock('../config/env', () => ({
  env: {
    NODE_ENV: 'test',
    ALLOWED_ORIGINS: undefined,
    AUTH_SECRET: 'x'.repeat(64),
    AUTH_PROXY_ENABLED: true,
    AUTH_PROXY_HEADER: 'Remote-User',
    AUTH_PROXY_SECRET: 'p'.repeat(64),
    // Allowlist du proxy d'authentification : seul 10.0.0.0/8 est un proxy de confiance.
    trustedIpRanges: [ipaddr.parseCIDR('10.0.0.0/8')],
  },
}))

vi.mock('../logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn(), debug: vi.fn() },
}))

vi.mock('../db/client', () => ({
  db: {
    selectFrom: vi.fn().mockReturnValue({
      select: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          executeTakeFirst: vi.fn().mockResolvedValue({ id: 'u1', username: 'admin', role: 'admin' }),
        }),
      }),
    }),
  },
  runMigrations: vi.fn().mockRejectedValue(new Error('main() arrêté exprès : seul createApp() est testé')),
}))
vi.mock('../db/backup', () => ({ backupDatabaseBeforeMigration: vi.fn() }))
vi.mock('../services/portainerStatus', () => ({
  refreshPortainerStatus: vi.fn(), startPortainerStatusMonitor: vi.fn(), getPortainerStatusResponse: vi.fn(),
}))
vi.mock('../services/deployQueue', () => ({ initDeployQueue: vi.fn() }))
vi.mock('../services/scheduler', () => ({ initScheduler: vi.fn() }))
vi.mock('../services/staleRecheck', () => ({ initStaleRecheckCron: vi.fn() }))

function exact(method: 'get' | 'post', routePath: string, status: number) {
  const router = Router()
  router[method](routePath, (req, res) => res.status(status).json({ ip: req.ip }))
  return router
}

// /api/auth/login répond toujours 401 (mauvais mot de passe) : seul le limiteur peut répondre 429.
vi.mock('../routes/auth', () => ({ authRouter: exact('post', '/login', 401) }))
vi.mock('../routes/health', () => ({ healthRouter: Router() }))
vi.mock('../routes/publicConfig', () => ({ publicConfigRouter: Router() }))
vi.mock('../routes/admin', () => ({ adminRouter: Router() }))
vi.mock('../routes/environments', () => ({ environmentsRouter: exact('get', '/', 200) }))
vi.mock('../routes/stacks', () => ({ stacksRouter: Router() }))
vi.mock('../routes/images', () => ({ imagesRouter: Router() }))
vi.mock('../routes/jobs', () => ({ jobsRouter: Router() }))
vi.mock('../routes/settings', () => ({ settingsRouter: Router() }))
vi.mock('../routes/logs', () => ({ logsRouter: Router() }))
vi.mock('../routes/scan', () => ({ scanRouter: Router() }))

let server: http.Server

beforeAll(async () => {
  vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)
  const { createApp } = await import('../index')
  const app = createApp()
  server = http.createServer((req, res) => {
    const peer = req.headers['x-test-peer']
    delete req.headers['x-test-peer']
    if (typeof peer === 'string') Object.defineProperty(req.socket, 'remoteAddress', { value: peer, configurable: true })
    app(req, res)
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
})

afterAll(async () => {
  server.closeAllConnections()
  await new Promise<void>(resolve => server.close(() => { resolve() }))
})

function login(peer: string, xff?: string) {
  const req = request(server).post('/api/auth/login').set('x-test-peer', peer).set('Connection', 'close').send({})
  return xff === undefined ? req : req.set('X-Forwarded-For', xff)
}

// authLimiter : 10 requêtes par fenêtre de 15 min et par clé (req.ip).
async function exhaust(peer: string, xff?: (i: number) => string): Promise<number[]> {
  const statuses: number[] = []
  for (let i = 0; i < 11; i++) statuses.push((await login(peer, xff?.(i))).status)
  return statuses
}

describe('T7 - trust proxy : loopback, linklocal, uniquelocal', () => {
  it('le réglage est exactement celui de la V1, jamais true', async () => {
    const { createApp } = await import('../index')
    expect(createApp().get('trust proxy')).toEqual(['loopback', 'linklocal', 'uniquelocal'])
  })

  it('accès direct depuis une IP publique : clé = IP du socket, limité à la 11e requête', async () => {
    const statuses = await exhaust('203.0.113.10')
    expect(statuses.slice(0, 10).every(s => s === 401)).toBe(true)
    expect(statuses[10]).toBe(429)
    // Un autre client direct garde son propre compteur.
    expect((await login('203.0.113.11')).status).toBe(401)
  })

  it('en-tête forgé par un pair public : ignoré, un X-Forwarded-For différent à chaque requête ne contourne rien', async () => {
    const statuses = await exhaust('203.0.113.20', i => `198.51.100.${i.toString()}`)
    expect(statuses[10]).toBe(429)
  })

  it('deux clients derrière un proxy privé (réseau Docker) : deux compteurs', async () => {
    const proxy = '172.18.0.2'
    const a = await exhaust(proxy, () => '198.51.100.201')
    expect(a[10]).toBe(429)
    // Même proxy, autre client : jamais limité par le compteur du premier.
    expect((await login(proxy, '198.51.100.202')).status).toBe(401)
  })

  it('IPv4 vue en IPv6 (::ffff:10.0.0.3), proxy privé : en-tête lu', async () => {
    const a = await exhaust('::ffff:10.0.0.3', () => '198.51.100.211')
    expect(a[10]).toBe(429)
    expect((await login('::ffff:10.0.0.3', '198.51.100.212')).status).toBe(401)
  })

  it('chaîne forgée devant le proxy : seule l\'entrée ajoutée par le proxy compte', async () => {
    // Le client écrit « 1.2.3.x », le proxy ajoute l'adresse réelle du client à droite.
    const statuses = await exhaust('172.18.0.3', i => `1.2.3.${i.toString()}, 198.51.100.221`)
    expect(statuses[10]).toBe(429)
  })
})

describe('T7 - authentification par proxy : toujours l\'IP du socket, jamais req.ip', () => {
  function proxied(peer: string, xff?: string) {
    const req = request(server).get('/api/environments')
      .set('x-test-peer', peer).set('Connection', 'close')
      .set('X-Proxy-Auth-Secret', PROXY_SECRET).set('Remote-User', 'admin')
    return xff === undefined ? req : req.set('X-Forwarded-For', xff)
  }

  it('socket dans AUTH_PROXY_TRUSTED_IPS : accepté', async () => {
    expect((await proxied('10.0.0.5')).status).toBe(200)
  })

  it('socket de confiance pour trust proxy (loopback) mais hors allowlist, X-Forwarded-For dans l\'allowlist : refusé', async () => {
    // req.ip vaudrait 10.0.0.5 : l'authentification par proxy ne doit pas le lire.
    const res = await proxied('127.0.0.1', '10.0.0.5')
    expect(res.status).toBe(401)
  })

  it('pair public avec X-Forwarded-For dans l\'allowlist : refusé', async () => {
    expect((await proxied('203.0.113.30', '10.0.0.5')).status).toBe(401)
  })
})
