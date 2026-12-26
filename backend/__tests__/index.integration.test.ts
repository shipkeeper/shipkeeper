import { describe, it, expect, vi, beforeEach } from 'vitest'
import request from 'supertest'
import { Router } from 'express'
import { createTestServer } from './helpers/testServer'

// Instancie createApp() - la VRAIE factory d'assemblage de backend/index.ts, pas un
// routeur isolé - pour garantir qu'une régression future de l'ordre de montage (une route
// publique qui deviendrait protégée par erreur, ou l'inverse) fait échouer ce test.
// requireAuth() N'EST PAS mocké : c'est le comportement réel de auth/rejet qui est vérifié.
//
// runMigrations() est mocké pour échouer (même stratégie que backend/__tests__/index.test.ts)
// afin que le module-level `main().catch(...)` de backend/index.ts (déclenché par tout import
// de ce module) échoue tôt et n'atteigne jamais app.listen() - createApp() est appelé
// séparément et directement par ce fichier, indépendamment du sort de main().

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

// Catch-all générique - SANS DANGER uniquement pour un routeur monté sur un préfixe qui
// lui est propre (`/api/admin`, `/api/auth`, `/api/environments`) : Express scope déjà les
// requêtes à ce préfixe avant que le routeur ne les voie. Ne JAMAIS l'utiliser pour un
// routeur monté sur le préfixe générique `/api` partagé par plusieurs routeurs (voir
// stubExactRouter ci-dessous et le commentaire au-dessus de son bloc de vi.mock).
function stubRouter(status = 200) {
  const router = Router()
  router.all('*', (_req, res) => res.status(status).json({ ok: true }))
  return router
}

// healthRouter/publicConfigRouter (montés SANS préfixe, app.use(healthRouter)) ET
// stacksRouter/imagesRouter/jobsRouter/logsRouter/scanRouter (tous montés sur le MÊME
// préfixe générique app.use('/api', ...), backend/index.ts:102-107) partagent le même
// piège : un stub '*' générique pour l'un d'eux intercepterait TOUTE requête destinée aux
// autres, puisque Express résout dans l'ordre de montage et que le premier catch-all
// répond avant que les suivants ne soient atteints. Pour healthRouter c'est un faux 200 sur
// /api/environments qui aurait pu faire passer le test d'auth silencieusement à côté du
// vrai bug (déjà rencontré et corrigé une fois dans ce fichier) ; pour stacksRouter et les
// 4 autres montés sur '/api', c'est stacksRouter (premier des cinq monté) qui répondrait à
// la place de imagesRouter/jobsRouter/logsRouter/scanRouter pour TOUTE requête, sans erreur
// visible. Aucun test actuel ne cible ces 5 routeurs individuellement, donc le bug est
// aujourd'hui invisible - mais ce fichier ne doit JAMAIS servir à tester leur comportement
// propre sans d'abord scoper leur stub à leur route réelle, comme fait ci-dessous.
function stubExactRouter(method: 'get' | 'post' | 'delete', routePath: string, status = 200) {
  const router = Router()
  router[method](routePath, (_req, res) => res.status(status).json({ ok: true }))
  return router
}

function multiRouteStub(routes: Array<{ method: 'get' | 'post' | 'delete'; path: string }>, status = 200) {
  const router = Router()
  for (const { method, path } of routes) {
    router[method](path, (_req, res) => res.status(status).json({ ok: true }))
  }
  return router
}

vi.mock('../routes/health', () => ({ healthRouter: stubExactRouter('get', '/health') }))
vi.mock('../routes/publicConfig', () => ({ publicConfigRouter: stubExactRouter('get', '/api/config/public') }))
vi.mock('../routes/auth', () => ({ authRouter: stubRouter() }))
vi.mock('../routes/admin', () => ({ adminRouter: stubRouter() }))
vi.mock('../routes/environments', () => ({ environmentsRouter: stubRouter() }))
vi.mock('../routes/stacks', () => ({ stacksRouter: stubExactRouter('get', '/stacks') }))
vi.mock('../routes/images', () => ({ imagesRouter: stubExactRouter('post', '/images/recheck') }))
vi.mock('../routes/jobs', () => ({
  jobsRouter: multiRouteStub([
    { method: 'post', path: '/stacks/:id/redeploy' },
    { method: 'get', path: '/jobs/:jobId/status' },
  ]),
}))
vi.mock('../routes/settings', () => ({ settingsRouter: stubRouter() }))
vi.mock('../routes/logs', () => ({
  logsRouter: multiRouteStub([
    { method: 'get', path: '/logs' },
    { method: 'get', path: '/logs/actors' },
    { method: 'delete', path: '/logs' },
  ]),
}))
vi.mock('../routes/scan', () => ({ scanRouter: stubExactRouter('post', '/scan') }))

describe('createApp() - frontière public/protégé réelle (backend/index.ts)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    // main() échoue toujours ici (runMigrations rejeté, cf. commentaire en tête de fichier)
    // et appelle process.exit(1) dans son .catch() - un process.exit non mocké tuerait le
    // worker Vitest. Même parade que backend/__tests__/index.test.ts.
    vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)
  })

  it('GET /health répond sans token (monté avant le middleware global)', async () => {
    const { createApp } = await import('../index')
    const testServer = await createTestServer(createApp())
    try {
      const res = await request(testServer.server).get('/health')
      expect(res.status).toBe(200)
    } finally {
      await testServer.close()
    }
  })

  it('GET /api/config/public répond sans token (monté avant le middleware global)', async () => {
    const { createApp } = await import('../index')
    const testServer = await createTestServer(createApp())
    try {
      const res = await request(testServer.server).get('/api/config/public')
      expect(res.status).toBe(200)
    } finally {
      await testServer.close()
    }
  })

  it("POST /api/auth/login n'est jamais bloqué par le middleware global (pas de 401 avant même la vérification des credentials)", async () => {
    const { createApp } = await import('../index')
    const testServer = await createTestServer(createApp())
    try {
      const res = await request(testServer.server).post('/api/auth/login').send({})
      expect(res.status).not.toBe(401)
    } finally {
      await testServer.close()
    }
  })

  it('GET /api/environments répond 401 sans token (monté après le middleware global)', async () => {
    const { createApp } = await import('../index')
    const testServer = await createTestServer(createApp())
    try {
      const res = await request(testServer.server).get('/api/environments')
      expect(res.status).toBe(401)
      expect(res.body).toEqual({ error: 'Unauthorized' })
    } finally {
      await testServer.close()
    }
  })

  // routes/about.ts n'a pas de requireAuth propre : la version n'est servie qu'aux utilisateurs connectés grâce à la
  // garde globale. Router réel (pas un stub).
  it('GET /api/about répond 401 sans token, sans la version (monté après le middleware global)', async () => {
    const { createApp } = await import('../index')
    const testServer = await createTestServer(createApp())
    try {
      const res = await request(testServer.server).get('/api/about')
      expect(res.status).toBe(401)
      expect(res.body).toEqual({ error: 'Unauthorized' })
    } finally {
      await testServer.close()
    }
  })

  // routes/portainer.ts n'a pas de requireAuth propre : la garde globale app.use('/api', …) de
  // createApp(), montée avant portainerRouter, est sa seule protection. Router réel (pas un stub).
  it('GET /api/portainer/status répond 401 sans token (monté après le middleware global)', async () => {
    const { createApp } = await import('../index')
    const { getPortainerStatusResponse } = await import('../services/portainerStatus')
    const testServer = await createTestServer(createApp())
    try {
      const res = await request(testServer.server).get('/api/portainer/status')
      expect(res.status).toBe(401)
      expect(res.body).toEqual({ error: 'Unauthorized' })
      expect(getPortainerStatusResponse).not.toHaveBeenCalled()
    } finally {
      await testServer.close()
    }
  })

  it('POST /api/portainer/status/recheck répond 401 sans token, sans aucun appel sortant vers Portainer', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const { createApp } = await import('../index')
    const { refreshPortainerStatus } = await import('../services/portainerStatus')
    vi.mocked(refreshPortainerStatus).mockClear()
    const testServer = await createTestServer(createApp())
    try {
      const res = await request(testServer.server).post('/api/portainer/status/recheck')
      expect(res.status).toBe(401)
      expect(res.body).toEqual({ error: 'Unauthorized' })
      expect(refreshPortainerStatus).not.toHaveBeenCalled()
      expect(fetchSpy).not.toHaveBeenCalled()
    } finally {
      await testServer.close()
      fetchSpy.mockRestore()
    }
  })
})
