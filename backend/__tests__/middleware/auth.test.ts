import { vi, describe, it, expect, beforeEach } from 'vitest'
import type { Request, Response, NextFunction } from 'express'
import jwt from 'jsonwebtoken'
import ipaddr from 'ipaddr.js'

const TEST_SECRET = 'test-secret-for-middleware-tests-long-enough'
const TEST_PROXY_SECRET = 'a'.repeat(64)

vi.mock('../../config/env', () => ({
  env: {
    AUTH_SECRET: TEST_SECRET,
    AUTH_PROXY_ENABLED: false,
    AUTH_PROXY_HEADER: 'Remote-User',
    AUTH_PROXY_SECRET: TEST_PROXY_SECRET,
    trustedIpRanges: [],
  },
}))

vi.mock('../../logger', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
  },
}))

vi.mock('../../db/client', () => ({
  db: {
    selectFrom: vi.fn().mockReturnThis(),
    select: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    executeTakeFirst: vi.fn(),
  },
}))

// `requireAuth()` returns a handler shaped `(req, res, next) => void` (standard Express async
// middleware pattern, cf. `asyncRoute` in backend/utils/asyncHandler.ts) - it does NOT return
// the underlying promise, so `await requireAuth()(req, res, next)` only awaits `undefined` and
// does not actually wait for the async work inside. `settled` resolves once either `next()` or
// `res.status()` is called, giving tests a reliable signal to await instead of relying on
// microtask-count coincidences (which broke silently once the finding #2 check added an extra
// `await` inside the handler).
function mockReqRes(token?: string, cookies: Record<string, string> = {}) {
  const allCookies = token ? { access_token: token, ...cookies } : cookies
  const req = { cookies: allCookies, headers: {} } as unknown as Request
  let resolveSettled: () => void
  const settled = new Promise<void>(resolve => { resolveSettled = resolve })
  const res = {
    status: vi.fn().mockImplementation(function (this: Response) { resolveSettled(); return res }),
    json: vi.fn().mockReturnThis(),
  } as unknown as Response
  const next = vi.fn().mockImplementation(() => { resolveSettled() }) as NextFunction
  return { req, res, next, settled }
}

describe('requireAuth - JWT mode', () => {
  beforeEach(() => {
    vi.resetModules()
  })

  function makeToken(payload: object, secret = TEST_SECRET, options?: jwt.SignOptions) {
    return jwt.sign(payload, secret, options)
  }

  it('appelle next() et attache req.user si token valide', async () => {
    const { requireAuth } = await import('../../middleware/auth')
    const token = makeToken({ sub: 'u1', username: 'admin', role: 'admin' }, TEST_SECRET, {
      expiresIn: 900,
    })
    const { req, res, next, settled } = mockReqRes(token)
    requireAuth()(req, res, next)
    await settled
    expect(next).toHaveBeenCalledOnce()
    expect(req.user).toEqual({ id: 'u1', username: 'admin', role: 'admin' })
  })

  it('retourne 401 si cookie absent', async () => {
    const { requireAuth } = await import('../../middleware/auth')
    const { req, res, next, settled } = mockReqRes(undefined)
    requireAuth()(req, res, next)
    await settled
    expect(res.status).toHaveBeenCalledWith(401)
    expect(next).not.toHaveBeenCalled()
  })

  it('retourne 401 si signature invalide', async () => {
    const { requireAuth } = await import('../../middleware/auth')
    const token = makeToken({ sub: 'u1', username: 'admin', role: 'admin' }, 'wrong-secret', {
      expiresIn: 900,
    })
    const { req, res, next, settled } = mockReqRes(token)
    requireAuth()(req, res, next)
    await settled
    expect(res.status).toHaveBeenCalledWith(401)
  })

  it('retourne 401 si token expiré', async () => {
    const { requireAuth } = await import('../../middleware/auth')
    const token = makeToken({ sub: 'u1', username: 'admin', role: 'admin' }, TEST_SECRET, {
      expiresIn: -1,
    })
    const { req, res, next, settled } = mockReqRes(token)
    requireAuth()(req, res, next)
    await settled
    expect(res.status).toHaveBeenCalledWith(401)
  })

  it('retourne 403 si rôle insuffisant (viewer accède à admin)', async () => {
    const { requireAuth } = await import('../../middleware/auth')
    const token = makeToken({ sub: 'u2', username: 'viewer', role: 'viewer' }, TEST_SECRET, {
      expiresIn: 900,
    })
    const { req, res, next, settled } = mockReqRes(token)
    requireAuth(['admin'])(req, res, next)
    await settled
    expect(res.status).toHaveBeenCalledWith(403)
    expect(next).not.toHaveBeenCalled()
  })

  it("admin accède à une route operator (hiérarchie des rôles)", async () => {
    const { requireAuth } = await import('../../middleware/auth')
    const token = makeToken({ sub: 'u1', username: 'admin', role: 'admin' }, TEST_SECRET, {
      expiresIn: 900,
    })
    const { req, res, next, settled } = mockReqRes(token)
    requireAuth(['operator'])(req, res, next)
    await settled
    expect(next).toHaveBeenCalledOnce()
  })
})

describe('requireAuth - credentials_changed_at (finding #2)', () => {
  beforeEach(() => {
    vi.resetModules()
  })

  function makeToken(payload: object, options?: jwt.SignOptions) {
    return jwt.sign(payload, TEST_SECRET, options)
  }

  it('token émis avant credentials_changed_at → rejeté (401) malgré signature/expiration valides', async () => {
    const { db } = await import('../../db/client')
    const mockDb = db as unknown as { selectFrom: ReturnType<typeof vi.fn> }
    const nowSeconds = Math.floor(Date.now() / 1000)
    mockDb.selectFrom = vi.fn().mockReturnValue({
      select: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          executeTakeFirst: vi.fn().mockResolvedValue({ credentials_changed_at: nowSeconds + 3600 }),
        }),
      }),
    })
    const { requireAuth } = await import('../../middleware/auth')
    // iat = now (jwt.sign default), well before credentials_changed_at posé 1h dans le "futur" du test
    const token = makeToken({ sub: 'u1', username: 'admin', role: 'admin' }, { expiresIn: 900 })
    const { req, res, next, settled } = mockReqRes(token)
    requireAuth()(req, res, next)
    await settled
    expect(res.status).toHaveBeenCalledWith(401)
    expect(next).not.toHaveBeenCalled()
  })

  it('token émis après credentials_changed_at → accepté normalement', async () => {
    const { db } = await import('../../db/client')
    const mockDb = db as unknown as { selectFrom: ReturnType<typeof vi.fn> }
    const nowSeconds = Math.floor(Date.now() / 1000)
    mockDb.selectFrom = vi.fn().mockReturnValue({
      select: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          executeTakeFirst: vi.fn().mockResolvedValue({ credentials_changed_at: nowSeconds - 3600 }),
        }),
      }),
    })
    const { requireAuth } = await import('../../middleware/auth')
    const token = makeToken({ sub: 'u1', username: 'admin', role: 'admin' }, { expiresIn: 900 })
    const { req, res, next, settled } = mockReqRes(token)
    requireAuth()(req, res, next)
    await settled
    expect(next).toHaveBeenCalledOnce()
    expect(req.user).toEqual({ id: 'u1', username: 'admin', role: 'admin' })
  })

  it('credentials_changed_at = null (jamais modifié) → toujours accepté', async () => {
    const { db } = await import('../../db/client')
    const mockDb = db as unknown as { selectFrom: ReturnType<typeof vi.fn> }
    mockDb.selectFrom = vi.fn().mockReturnValue({
      select: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          executeTakeFirst: vi.fn().mockResolvedValue({ credentials_changed_at: null }),
        }),
      }),
    })
    const { requireAuth } = await import('../../middleware/auth')
    const token = makeToken({ sub: 'u1', username: 'admin', role: 'admin' }, { expiresIn: 900 })
    const { req, res, next, settled } = mockReqRes(token)
    requireAuth()(req, res, next)
    await settled
    expect(next).toHaveBeenCalledOnce()
  })

  it('le cache TTL évite une lecture DB à chaque requête (pas de round-trip DB à chaque appel)', async () => {
    const { db } = await import('../../db/client')
    const mockDb = db as unknown as { selectFrom: ReturnType<typeof vi.fn> }
    const executeTakeFirst = vi.fn().mockResolvedValue({ credentials_changed_at: null })
    mockDb.selectFrom = vi.fn().mockReturnValue({
      select: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({ executeTakeFirst }),
      }),
    })
    const { requireAuth } = await import('../../middleware/auth')
    const token = makeToken({ sub: 'u1', username: 'admin', role: 'admin' }, { expiresIn: 900 })

    const first = mockReqRes(token)
    requireAuth()(first.req, first.res, first.next)
    await first.settled

    const second = mockReqRes(token)
    requireAuth()(second.req, second.res, second.next)
    await second.settled

    // Deux requêtes rapprochées pour le même utilisateur → une seule lecture DB (cache hit sur
    // la seconde), pas deux - c'est la propriété que le cache TTL est censé fournir.
    expect(executeTakeFirst).toHaveBeenCalledTimes(1)
    expect(first.next).toHaveBeenCalledOnce()
    expect(second.next).toHaveBeenCalledOnce()
  })
})

describe('requireAuth - proxy mode', () => {
  function mockProxyReqRes(
    headers: Record<string, string | string[]>,
    remoteAddress: string | undefined = '203.0.113.10'
  ) {
    const req = {
      cookies: {},
      headers,
      socket: { remoteAddress },
    } as unknown as Request
    let resolveSettled: () => void
    const settled = new Promise<void>(resolve => { resolveSettled = resolve })
    const res = {
      status: vi.fn().mockImplementation(function (this: Response) { resolveSettled(); return res }),
      json: vi.fn().mockReturnThis(),
    } as unknown as Response
    const next = vi.fn().mockImplementation(() => { resolveSettled() }) as NextFunction
    return { req, res, next, settled }
  }

  function mockDbUser(user: { id: string; username: string; role: string }) {
    return {
      selectFrom: vi.fn().mockReturnValue({
        select: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ executeTakeFirst: vi.fn().mockResolvedValue(user) }),
        }),
      }),
    }
  }

  async function setDbUser(user: { id: string; username: string; role: string }) {
    const { db } = await import('../../db/client')
    const mockDb = db as unknown as { selectFrom: ReturnType<typeof vi.fn> }
    Object.assign(mockDb, mockDbUser(user))
  }

  beforeEach(() => {
    vi.resetModules()
    vi.doMock('../../config/env', () => ({
      env: {
        AUTH_SECRET: TEST_SECRET,
        AUTH_PROXY_ENABLED: true,
        AUTH_PROXY_HEADER: 'Remote-User',
        AUTH_PROXY_SECRET: TEST_PROXY_SECRET,
        trustedIpRanges: [],
      },
    }))
  })

  it('authentifie via header proxy si secret valide et user trouvé en base', async () => {
    await setDbUser({ id: 'u1', username: 'admin', role: 'admin' })
    const { requireAuth } = await import('../../middleware/auth')
    const { req, res, next, settled } = mockProxyReqRes({
      'remote-user': 'admin',
      'x-proxy-auth-secret': TEST_PROXY_SECRET,
    })
    requireAuth()(req, res, next)
    await settled
    expect(next).toHaveBeenCalledOnce()
    expect(req.user?.username).toBe('admin')
  })

  it('retourne 401 si header proxy absent (secret valide fourni)', async () => {
    const { requireAuth } = await import('../../middleware/auth')
    const { req, res, next, settled } = mockProxyReqRes({ 'x-proxy-auth-secret': TEST_PROXY_SECRET })
    requireAuth()(req, res, next)
    await settled
    expect(res.status).toHaveBeenCalledWith(401)
    expect(next).not.toHaveBeenCalled()
  })

  it('retourne 401 si X-Proxy-Auth-Secret absent, même avec un header username forgé', async () => {
    const { requireAuth } = await import('../../middleware/auth')
    const { req, res, next, settled } = mockProxyReqRes({ 'remote-user': 'admin' })
    requireAuth()(req, res, next)
    await settled
    expect(res.status).toHaveBeenCalledWith(401)
    expect(next).not.toHaveBeenCalled()
  })

  it('retourne 401 si X-Proxy-Auth-Secret invalide', async () => {
    const { requireAuth } = await import('../../middleware/auth')
    const { req, res, next, settled } = mockProxyReqRes({
      'remote-user': 'admin',
      'x-proxy-auth-secret': 'wrong-secret-value-1234567890123456789012345678',
    })
    requireAuth()(req, res, next)
    await settled
    expect(res.status).toHaveBeenCalledWith(401)
    expect(next).not.toHaveBeenCalled()
  })

  it('retourne 401 si X-Proxy-Auth-Secret dupliqué (tableau) - jamais un `as string` non vérifié', async () => {
    const { requireAuth } = await import('../../middleware/auth')
    const { req, res, next, settled } = mockProxyReqRes({
      'remote-user': 'admin',
      'x-proxy-auth-secret': [TEST_PROXY_SECRET, TEST_PROXY_SECRET],
    })
    requireAuth()(req, res, next)
    await settled
    expect(res.status).toHaveBeenCalledWith(401)
    expect(next).not.toHaveBeenCalled()
  })

  describe('avec AUTH_PROXY_TRUSTED_IPS configuré (secret + IP en AND)', () => {
    beforeEach(() => {
      vi.resetModules()
      vi.doMock('../../config/env', () => ({
        env: {
          AUTH_SECRET: TEST_SECRET,
          AUTH_PROXY_ENABLED: true,
          AUTH_PROXY_HEADER: 'Remote-User',
          AUTH_PROXY_SECRET: TEST_PROXY_SECRET,
          trustedIpRanges: [ipaddr.parseCIDR('192.168.1.0/24')],
        },
      }))
    })

    it('secret valide + IP dans l\'allowlist → authentifié', async () => {
      await setDbUser({ id: 'u1', username: 'admin', role: 'admin' })
      const { requireAuth } = await import('../../middleware/auth')
      const { req, res, next, settled } = mockProxyReqRes(
        { 'remote-user': 'admin', 'x-proxy-auth-secret': TEST_PROXY_SECRET },
        '192.168.1.42'
      )
      requireAuth()(req, res, next)
      await settled
      expect(next).toHaveBeenCalledOnce()
    })

    it('secret valide + IP HORS allowlist → 401 (preuve de l\'AND, pas seulement anti-spoofing de header)', async () => {
      const { requireAuth } = await import('../../middleware/auth')
      const { req, res, next, settled } = mockProxyReqRes(
        { 'remote-user': 'admin', 'x-proxy-auth-secret': TEST_PROXY_SECRET },
        '203.0.113.10'
      )
      requireAuth()(req, res, next)
      await settled
      expect(res.status).toHaveBeenCalledWith(401)
      expect(next).not.toHaveBeenCalled()
    })

    it('X-Forwarded-For forgé avec une IP de l\'allowlist, connexion TCP réelle hors allowlist → 401 (req.ip non utilisé)', async () => {
      const { requireAuth } = await import('../../middleware/auth')
      const { req, res, next, settled } = mockProxyReqRes(
        {
          'remote-user': 'admin',
          'x-proxy-auth-secret': TEST_PROXY_SECRET,
          'x-forwarded-for': '192.168.1.42',
        },
        '203.0.113.10'
      )
      requireAuth()(req, res, next)
      await settled
      expect(res.status).toHaveBeenCalledWith(401)
      expect(next).not.toHaveBeenCalled()
    })

    it('IP au format IPv4-mapped IPv6 (::ffff:192.168.1.42) → correctement matchée', async () => {
      await setDbUser({ id: 'u1', username: 'admin', role: 'admin' })
      const { requireAuth } = await import('../../middleware/auth')
      const { req, res, next, settled } = mockProxyReqRes(
        { 'remote-user': 'admin', 'x-proxy-auth-secret': TEST_PROXY_SECRET },
        '::ffff:192.168.1.42'
      )
      requireAuth()(req, res, next)
      await settled
      expect(next).toHaveBeenCalledOnce()
    })

    it('req.socket.remoteAddress undefined → 401 propre, pas de crash', async () => {
      const { requireAuth } = await import('../../middleware/auth')
      const { req, res, next, settled } = mockProxyReqRes(
        { 'remote-user': 'admin', 'x-proxy-auth-secret': TEST_PROXY_SECRET },
        undefined
      )
      requireAuth()(req, res, next)
      await settled
      expect(res.status).toHaveBeenCalledWith(401)
      expect(next).not.toHaveBeenCalled()
    })

    it('corps de réponse identique entre "secret invalide" et "IP hors allowlist" - pas de fuite d\'information', async () => {
      const { requireAuth } = await import('../../middleware/auth')

      const badSecret = mockProxyReqRes(
        { 'remote-user': 'admin', 'x-proxy-auth-secret': 'wrong-secret-value-1234567890123456789012345678' },
        '192.168.1.42'
      )
      requireAuth()(badSecret.req, badSecret.res, badSecret.next)
      await badSecret.settled

      const badIp = mockProxyReqRes(
        { 'remote-user': 'admin', 'x-proxy-auth-secret': TEST_PROXY_SECRET },
        '203.0.113.10'
      )
      requireAuth()(badIp.req, badIp.res, badIp.next)
      await badIp.settled

      expect(badSecret.res.status).toHaveBeenCalledWith(401)
      expect(badIp.res.status).toHaveBeenCalledWith(401)
      expect(badSecret.res.json).toHaveBeenCalledWith({ error: 'Unauthorized' })
      expect(badIp.res.json).toHaveBeenCalledWith({ error: 'Unauthorized' })
    })
  })

  describe('avec AUTH_PROXY_TRUSTED_IPS mixte IPv4 + IPv6', () => {
    beforeEach(() => {
      vi.resetModules()
      vi.doMock('../../config/env', () => ({
        env: {
          AUTH_SECRET: TEST_SECRET,
          AUTH_PROXY_ENABLED: true,
          AUTH_PROXY_HEADER: 'Remote-User',
          AUTH_PROXY_SECRET: TEST_PROXY_SECRET,
          trustedIpRanges: [ipaddr.parseCIDR('192.168.1.0/24'), ipaddr.parseCIDR('fd00::/8')],
        },
      }))
    })

    it('requête IPv4 matchant l\'entrée IPv4 → authentifiée malgré l\'entrée IPv6 dans la liste', async () => {
      await setDbUser({ id: 'u1', username: 'admin', role: 'admin' })
      const { requireAuth } = await import('../../middleware/auth')
      const { req, res, next, settled } = mockProxyReqRes(
        { 'remote-user': 'admin', 'x-proxy-auth-secret': TEST_PROXY_SECRET },
        '192.168.1.42'
      )
      requireAuth()(req, res, next)
      await settled
      expect(next).toHaveBeenCalledOnce()
    })
  })
})
