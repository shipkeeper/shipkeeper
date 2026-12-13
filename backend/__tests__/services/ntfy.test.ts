import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../../db/client', () => ({
  db: {
    selectFrom: vi.fn(),
  },
}))

vi.mock('../../logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}))

vi.mock('../../config/env', () => ({
  env: { NTFY_URL: undefined, NTFY_TOPIC: undefined, NTFY_TOKEN: undefined, DEFAULT_LANGUAGE: 'fr' },
  isNtfyConfigured: (e: { NTFY_URL?: string; NTFY_TOPIC?: string }) => Boolean(e.NTFY_URL && e.NTFY_TOPIC),
}))

const mockFetch = vi.fn()
vi.stubGlobal('fetch', mockFetch)

import { db } from '../../db/client'
import { env } from '../../config/env'
import { logger } from '../../logger'
import {
  sendScanNotification,
  sendScanFailedNotification,
  sendDeployNotification,
  checkNtfyConnectivity,
} from '../../services/ntfy'

const mockDb = db as unknown as {
  selectFrom: ReturnType<typeof vi.fn>
}
const mockEnv = env as unknown as {
  NTFY_URL: string | undefined
  NTFY_TOPIC: string | undefined
  NTFY_TOKEN: string | undefined
  DEFAULT_LANGUAGE: 'fr' | 'en'
}

const TOKEN = 'tk_super-secret-ntfy-token-value'

function makeDbChain(enabledValue: string | undefined) {
  const chain = {
    select: vi.fn(),
    where: vi.fn(),
    executeTakeFirst: vi.fn().mockResolvedValue(enabledValue === undefined ? undefined : { value: enabledValue }),
  }
  chain.select.mockReturnValue(chain)
  chain.where.mockReturnValue(chain)
  return chain
}

function scanResult(stacksToHoist: number) {
  const imagesToUpdate = stacksToHoist
  return {
    stacksToHoist,
    imagesToUpdate,
    environments: [{ name: 'production', status: 'scanned' as const, stacksToHoist, imagesToUpdate, errors: 0 }],
  }
}

function sentBody(): { title: string; message: string; tags: string[] } {
  const [, init] = mockFetch.mock.calls[0] as [string, { body: string }]
  return JSON.parse(init.body) as { title: string; message: string; tags: string[] }
}

beforeEach(() => {
  vi.clearAllMocks()
  mockEnv.NTFY_URL = 'http://ntfy.example.com'
  mockEnv.NTFY_TOPIC = 'shipkeeper'
  mockEnv.NTFY_TOKEN = undefined
  mockEnv.DEFAULT_LANGUAGE = 'fr'
})

describe('sendScanNotification', () => {
  it('sends notification when ntfy is enabled', async () => {
    mockDb.selectFrom.mockReturnValue(makeDbChain('true'))
    mockFetch.mockResolvedValue({ ok: true })

    await sendScanNotification(scanResult(3))

    expect(mockFetch).toHaveBeenCalledWith(
      'http://ntfy.example.com',
      expect.objectContaining({ method: 'POST', signal: expect.any(AbortSignal) as unknown })
    )
  })

  it('publishes JSON to the root URL with the topic in the body, not in the path', async () => {
    mockEnv.NTFY_TOPIC = 'alerts/../admin?x=1'
    mockDb.selectFrom.mockReturnValue(makeDbChain('true'))
    mockFetch.mockResolvedValue({ ok: true })

    await sendScanNotification(scanResult(1))

    const [url, initOptions] = mockFetch.mock.calls[0] as [string, { body: string }]
    expect(url).toBe('http://ntfy.example.com')
    const body = JSON.parse(initOptions.body) as { topic: string }
    expect(body.topic).toBe('alerts/../admin?x=1')
  })

  // Un sondage déroulé avec des images en échec reste « Sondage terminé » (host-b, n8n en 429).
  it('images en échec dans un environnement sondé → « Sondage terminé », nombre à hisser, erreurs comptées, pas d\'alerte', async () => {
    mockDb.selectFrom.mockReturnValue(makeDbChain('true'))
    mockFetch.mockResolvedValue({ ok: true })

    await sendScanNotification({
      stacksToHoist: 7,
      imagesToUpdate: 7,
      environments: [{ name: 'host-b', status: 'scanned', stacksToHoist: 7, imagesToUpdate: 7, errors: 1 }],
    })

    const body = sentBody()
    expect(body.title).toBe('ShipKeeper - Sondage terminé')
    expect(body.message.split('\n')[0]).toMatch(/^Sondage terminé : 7 /)
    expect(body.message).toContain('host-b')
    expect(body.message).toContain('1 erreur(s) de vérification')
    expect(body.tags).not.toContain('warning')
  })

  it('does not send when ntfy is disabled', async () => {
    mockDb.selectFrom.mockReturnValue(makeDbChain('false'))

    await sendScanNotification(scanResult(3))

    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('does not send when the enabled preference is absent', async () => {
    mockDb.selectFrom.mockReturnValue(makeDbChain(undefined))

    await sendScanNotification(scanResult(1))

    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('does not send when NTFY_TOPIC is absent from env, even if enabled', async () => {
    mockEnv.NTFY_TOPIC = undefined
    mockDb.selectFrom.mockReturnValue(makeDbChain('true'))

    await sendScanNotification(scanResult(1))

    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('logs warn on fetch failure (does not throw)', async () => {
    mockDb.selectFrom.mockReturnValue(makeDbChain('true'))
    mockFetch.mockRejectedValue(new Error('network error'))

    await expect(
      sendScanNotification(scanResult(1))
    ).resolves.toBeUndefined()

    const { logger } = await import('../../logger')
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ err: 'network error' }),
      expect.stringContaining('(see docs/errors.md#e011)')
    )
  })

  it('logs warn when ntfy returns non-ok status (does not throw)', async () => {
    mockDb.selectFrom.mockReturnValue(makeDbChain('true'))
    mockFetch.mockResolvedValue({ ok: false, status: 503 })

    await expect(
      sendScanNotification(scanResult(1))
    ).resolves.toBeUndefined()
  })
})

describe('sendScanNotification - textes envoyés', () => {
  beforeEach(() => {
    mockDb.selectFrom.mockReturnValue(makeDbChain('true'))
    mockFetch.mockResolvedValue({ ok: true })
  })

  it('0 mise à jour : envoyée quand même', async () => {
    await sendScanNotification({
      stacksToHoist: 0,
      imagesToUpdate: 0,
      environments: [{ name: 'production', status: 'scanned', stacksToHoist: 0, imagesToUpdate: 0, errors: 0 }],
    })

    expect(sentBody()).toEqual({
      topic: 'shipkeeper',
      title: 'ShipKeeper - Sondage terminé',
      message: 'Sondage terminé : aucune stack à hisser\n• production : aucune stack à hisser',
      tags: ['white_check_mark', 'docker'],
    })
  })

  it('plusieurs environnements avec mises à jour : total + détail par environnement', async () => {
    await sendScanNotification({
      stacksToHoist: 3,
      imagesToUpdate: 5,
      environments: [
        { name: 'production', status: 'scanned', stacksToHoist: 2, imagesToUpdate: 3, errors: 0 },
        { name: 'staging', status: 'scanned', stacksToHoist: 1, imagesToUpdate: 2, errors: 1 },
      ],
    })

    expect(sentBody().message).toBe(
      'Sondage terminé : 3 stack(s) à hisser (5 image(s))\n' +
        '• production : 2 stack(s) à hisser (3 image(s))\n' +
        '• staging : 1 stack(s) à hisser (2 image(s)), 1 erreur(s) de vérification'
    )
    expect(sentBody().tags).toEqual(['arrow_up', 'docker'])
  })

  it('un environnement hors ligne : signalé dès la 2e ligne, jamais masqué par le total', async () => {
    await sendScanNotification({
      stacksToHoist: 0,
      imagesToUpdate: 0,
      environments: [
        { name: 'production', status: 'scanned', stacksToHoist: 0, imagesToUpdate: 0, errors: 0 },
        { name: 'staging', status: 'offline', stacksToHoist: 0, imagesToUpdate: 0, errors: 0 },
        { name: 'dev', status: 'unreachable', stacksToHoist: 0, imagesToUpdate: 0, errors: 0 },
      ],
    })

    expect(sentBody().message).toBe(
      'Sondage terminé : aucune stack à hisser\n' +
        'Attention : 2 environnement(s) non sondé(s)\n' +
        '• production : aucune stack à hisser\n' +
        '• staging : hors ligne - non sondé\n' +
        '• dev : stacks inaccessibles - non sondé'
    )
    expect(sentBody().tags).toEqual(['warning', 'docker'])
  })
})

describe('sendDeployNotification', () => {
  it('sends success notification when ntfy is enabled', async () => {
    mockDb.selectFrom.mockReturnValue(makeDbChain('true'))
    mockFetch.mockResolvedValue({ ok: true })

    await sendDeployNotification({ stackName: 'myapp', status: 'success' })

    expect(mockFetch).toHaveBeenCalledWith(
      'http://ntfy.example.com',
      expect.objectContaining({ method: 'POST' })
    )
    const [, initOptions] = mockFetch.mock.calls[0] as [string, { body: string }]
    const body = JSON.parse(initOptions.body) as { title: string; message: string }
    expect(body.title).toBe('ShipKeeper - Stack ancrée')
    expect(body.message).toBe('Stack myapp ancrée')
  })

  it('sends error notification on deploy failure', async () => {
    mockDb.selectFrom.mockReturnValue(makeDbChain('true'))
    mockFetch.mockResolvedValue({ ok: true })

    await sendDeployNotification({ stackName: 'myapp', status: 'error' })

    const [, initOptions] = mockFetch.mock.calls[0] as [string, { body: string }]
    const body = JSON.parse(initOptions.body) as { title: string; message: string }
    expect(body.title).toBe('ShipKeeper - Échec du déploiement')
    expect(body.message).toBe('Échec du déploiement de myapp')
  })

  it('résultat inconnu (unknown) : notification dédiée, ni succès ni échec', async () => {
    mockDb.selectFrom.mockReturnValue(makeDbChain('true'))
    mockFetch.mockResolvedValue({ ok: true })

    await sendDeployNotification({ stackName: 'myapp', status: 'unknown' })

    const [, initOptions] = mockFetch.mock.calls[0] as [string, { body: string }]
    const body = JSON.parse(initOptions.body) as { title: string; message: string; tags: string[] }
    expect(body.title).toBe('ShipKeeper - Résultat du hissage inconnu')
    expect(body.message).toBe('Résultat du hissage de myapp inconnu : vérifier la stack dans Portainer')
    expect(body.tags).toEqual(['grey_question', 'docker'])
  })

  it('hissage interrompu avant l\'envoi (interrupted) : notification dédiée, rien n\'a été modifié', async () => {
    mockDb.selectFrom.mockReturnValue(makeDbChain('true'))
    mockFetch.mockResolvedValue({ ok: true })

    await sendDeployNotification({ stackName: 'myapp', status: 'interrupted' })

    const [, initOptions] = mockFetch.mock.calls[0] as [string, { body: string }]
    const body = JSON.parse(initOptions.body) as { title: string; message: string; tags: string[] }
    expect(body.title).toBe('ShipKeeper - Hissage interrompu')
    expect(body.message).toBe("Hissage de myapp interrompu avant l'envoi : rien n'a été modifié")
    expect(body.tags).toEqual(['pause_button', 'docker'])
  })

  it('does not send when disabled', async () => {
    mockDb.selectFrom.mockReturnValue(makeDbChain('false'))

    await sendDeployNotification({ stackName: 'myapp', status: 'success' })

    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('does not throw on fetch error', async () => {
    mockDb.selectFrom.mockReturnValue(makeDbChain('true'))
    mockFetch.mockRejectedValue(new Error('timeout'))

    await expect(
      sendDeployNotification({ stackName: 'myapp', status: 'success' })
    ).resolves.toBeUndefined()

    const { logger } = await import('../../logger')
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ err: 'timeout' }),
      expect.stringContaining('(see docs/errors.md#e011)')
    )
  })

  it('never throws when the preference read itself fails (fire-and-forget caller)', async () => {
    const chain = makeDbChain('true')
    chain.executeTakeFirst.mockRejectedValue(new Error('SQLITE_BUSY'))
    mockDb.selectFrom.mockReturnValue(chain)

    await expect(sendDeployNotification({ stackName: 'myapp', status: 'error' })).resolves.toBeUndefined()

    expect(mockFetch).not.toHaveBeenCalled()
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ err: 'SQLITE_BUSY' }),
      expect.stringContaining('(see docs/errors.md#e011)')
    )
  })
})

describe('checkNtfyConnectivity', () => {
  it('returns connected when HEAD request succeeds', async () => {
    mockFetch.mockResolvedValue({ ok: true, status: 200 })

    const result = await checkNtfyConnectivity()

    expect(result).toBe('connected')
  })

  it('returns connected when HEAD returns 405 (method not allowed)', async () => {
    mockFetch.mockResolvedValue({ ok: false, status: 405 })

    const result = await checkNtfyConnectivity()

    expect(result).toBe('connected')
  })

  it('returns error when HEAD request fails', async () => {
    mockFetch.mockResolvedValue({ ok: false, status: 503 })

    const result = await checkNtfyConnectivity()

    expect(result).toBe('error')
  })

  it('returns error on network failure', async () => {
    mockFetch.mockRejectedValue(new Error('ECONNREFUSED'))

    const result = await checkNtfyConnectivity()

    expect(result).toBe('error')
  })

  it('logue un warn avec référence E011 sur échec réseau (non-régression - chemin auparavant silencieux)', async () => {
    mockFetch.mockRejectedValue(new Error('ECONNREFUSED'))

    await checkNtfyConnectivity()

    const { logger } = await import('../../logger')
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ err: 'ECONNREFUSED' }),
      expect.stringContaining('(see docs/errors.md#e011)')
    )
  })

  it('reads NTFY_URL/NTFY_TOPIC from env without querying the database', async () => {
    mockFetch.mockResolvedValue({ ok: true, status: 200 })

    const result = await checkNtfyConnectivity()

    expect(result).toBe('connected')
    expect(mockFetch).toHaveBeenCalledWith(
      'http://ntfy.example.com',
      expect.objectContaining({ method: 'HEAD', signal: expect.any(AbortSignal) as unknown })
    )
    expect(mockDb.selectFrom).not.toHaveBeenCalled()
  })

  it('returns not_configured when NTFY_URL is absent', async () => {
    mockEnv.NTFY_URL = undefined

    const result = await checkNtfyConnectivity()

    expect(result).toBe('not_configured')
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('returns not_configured when NTFY_TOPIC is absent', async () => {
    mockEnv.NTFY_TOPIC = undefined

    const result = await checkNtfyConnectivity()

    expect(result).toBe('not_configured')
    expect(mockFetch).not.toHaveBeenCalled()
  })
})

describe('NTFY_TOKEN - authentification Bearer', () => {
  beforeEach(() => {
    mockEnv.NTFY_TOKEN = TOKEN
  })

  it('sends the token as Bearer on publish', async () => {
    mockDb.selectFrom.mockReturnValue(makeDbChain('true'))
    mockFetch.mockResolvedValue({ ok: true })

    await sendScanNotification(scanResult(1))

    const [, init] = mockFetch.mock.calls[0] as [string, { headers: Record<string, string> }]
    expect(init.headers.Authorization).toBe(`Bearer ${TOKEN}`)
  })

  it('sends no Authorization header without NTFY_TOKEN', async () => {
    mockEnv.NTFY_TOKEN = undefined
    mockDb.selectFrom.mockReturnValue(makeDbChain('true'))
    mockFetch.mockResolvedValue({ ok: true })

    await sendScanNotification(scanResult(1))

    const [, init] = mockFetch.mock.calls[0] as [string, { headers: Record<string, string> }]
    expect(init.headers).not.toHaveProperty('Authorization')
  })

  it('status: validates the token with GET /v1/account (Bearer, timeout) instead of HEAD', async () => {
    mockEnv.NTFY_URL = 'http://ntfy.example.com/'
    mockFetch.mockResolvedValue({ ok: true, status: 200 })

    expect(await checkNtfyConnectivity()).toBe('connected')

    expect(mockFetch).toHaveBeenCalledTimes(1)
    const [url, init] = mockFetch.mock.calls[0] as [string, { method?: string; headers: Record<string, string>; signal: unknown }]
    expect(url).toBe('http://ntfy.example.com/v1/account')
    expect(init.method).toBeUndefined()
    expect(init.headers.Authorization).toBe(`Bearer ${TOKEN}`)
    expect(init.signal).toBeInstanceOf(AbortSignal)
  })

  it.each([401, 403])('status: %i on /v1/account → error', async status => {
    mockFetch.mockResolvedValue({ ok: false, status })

    expect(await checkNtfyConnectivity()).toBe('error')
  })

  // Serveur sans contrôle d'accès (auth-file absent) : ntfy ignore le token et sert
  // /v1/account en anonyme (server/server_auth.go maybeAuthenticate, server/server.go
  // « Allowed by anonymous ») - 200, jamais « Erreur » à tort.
  it('status: server without access control answers 200 anonymously → connected', async () => {
    mockFetch.mockResolvedValue({ ok: true, status: 200, json: () => Promise.resolve({ limits: {}, stats: {} }) })

    expect(await checkNtfyConnectivity()).toBe('connected')
  })

  it('status: 404 on /v1/account (server without the /v1 API) → falls back to HEAD reachability', async () => {
    mockFetch
      .mockResolvedValueOnce({ ok: false, status: 404 })
      .mockResolvedValueOnce({ ok: true, status: 200 })

    expect(await checkNtfyConnectivity()).toBe('connected')
    const [, headInit] = mockFetch.mock.calls[1] as [string, { method: string }]
    expect(headInit.method).toBe('HEAD')
  })

  describe('non-fuite de NTFY_TOKEN', () => {
    // Erreur réseau réaliste (undici) : TypeError('fetch failed') dont la cause porte le code
    // système - plus une propriété headers simulant une erreur qui embarquerait la requête,
    // pour vérifier que describeError parcourt la chaîne sans jamais en extraire le token.
    function networkErrorWithNestedCause(): Error {
      const cause = Object.assign(new Error('connect ECONNREFUSED 10.0.0.5:443'), {
        code: 'ECONNREFUSED',
        syscall: 'connect',
        address: '10.0.0.5',
        port: 443,
        headers: { authorization: `Bearer ${TOKEN}` },
      })
      return new TypeError('fetch failed', { cause })
    }

    function loggedWarnings(): string {
      return JSON.stringify((logger.warn as ReturnType<typeof vi.fn>).mock.calls)
    }

    it('publish failure: the cause chain is walked and logged, the token is not', async () => {
      mockDb.selectFrom.mockReturnValue(makeDbChain('true'))
      mockFetch.mockRejectedValue(networkErrorWithNestedCause())

      await sendScanNotification(scanResult(1))

      const [payload] = (logger.warn as ReturnType<typeof vi.fn>).mock.calls[0] as [{ cause: { code?: string }[] }]
      expect(payload.cause).toHaveLength(2)
      expect(payload.cause[1].code).toBe('ECONNREFUSED')
      expect(loggedWarnings()).not.toContain(TOKEN)
    })

    it('status failure (network and 401): the token is never logged nor returned', async () => {
      mockFetch.mockRejectedValueOnce(networkErrorWithNestedCause())
      const networkStatus = await checkNtfyConnectivity()
      mockFetch.mockResolvedValueOnce({ ok: false, status: 401 })
      const rejectedStatus = await checkNtfyConnectivity()

      expect(networkStatus).toBe('error')
      expect(rejectedStatus).toBe('error')
      const [payload] = (logger.warn as ReturnType<typeof vi.fn>).mock.calls[0] as [{ cause: { code?: string }[] }]
      expect(payload.cause[1].code).toBe('ECONNREFUSED')
      expect(loggedWarnings()).not.toContain(TOKEN)
      expect(JSON.stringify([networkStatus, rejectedStatus])).not.toContain(TOKEN)
    })
  })
})

describe('langue des notifications = DEFAULT_LANGUAGE', () => {
  const scanWithOfflineEnv = {
    stacksToHoist: 1,
    imagesToUpdate: 2,
    environments: [
      { name: 'production', status: 'scanned' as const, stacksToHoist: 1, imagesToUpdate: 2, errors: 1 },
      { name: 'staging', status: 'offline' as const, stacksToHoist: 0, imagesToUpdate: 0, errors: 0 },
      { name: 'dev', status: 'unreachable' as const, stacksToHoist: 0, imagesToUpdate: 0, errors: 0 },
    ],
  }

  beforeEach(() => {
    mockDb.selectFrom.mockReturnValue(makeDbChain('true'))
    mockFetch.mockResolvedValue({ ok: true })
  })

  it.each([
    {
      lang: 'fr' as const,
      title: 'ShipKeeper - Sondage terminé',
      message:
        'Sondage terminé : 1 stack(s) à hisser (2 image(s))\n' +
        'Attention : 2 environnement(s) non sondé(s)\n' +
        '• production : 1 stack(s) à hisser (2 image(s)), 1 erreur(s) de vérification\n' +
        '• staging : hors ligne - non sondé\n' +
        '• dev : stacks inaccessibles - non sondé',
    },
    {
      lang: 'en' as const,
      title: 'ShipKeeper - Scout complete',
      message:
        'Scout complete: 1 stack(s) to hoist (2 image(s))\n' +
        'Warning: 2 environment(s) not scouted\n' +
        '• production: 1 stack(s) to hoist (2 image(s)), 1 check error(s)\n' +
        '• staging: offline - not scouted\n' +
        '• dev: stacks unreachable - not scouted',
    },
  ])('sondage terminé ($lang)', async ({ lang, title, message }) => {
    mockEnv.DEFAULT_LANGUAGE = lang

    await sendScanNotification(scanWithOfflineEnv)

    expect(sentBody().title).toBe(title)
    expect(sentBody().message).toBe(message)
  })

  it.each([
    { lang: 'fr' as const, status: 'success' as const, title: 'ShipKeeper - Stack ancrée', message: 'Stack myapp ancrée' },
    { lang: 'en' as const, status: 'success' as const, title: 'ShipKeeper - Stack anchored', message: 'Stack myapp anchored' },
    { lang: 'fr' as const, status: 'error' as const, title: 'ShipKeeper - Échec du déploiement', message: 'Échec du déploiement de myapp' },
    { lang: 'en' as const, status: 'error' as const, title: 'ShipKeeper - Deployment failed', message: 'Deployment failed for myapp' },
  ])('déploiement $status ($lang)', async ({ lang, status, title, message }) => {
    mockEnv.DEFAULT_LANGUAGE = lang

    await sendDeployNotification({ stackName: 'myapp', status })

    expect(sentBody().title).toBe(title)
    expect(sentBody().message).toBe(message)
  })
})

describe('sendScanFailedNotification - « Sondage échoué »', () => {
  beforeEach(() => {
    mockDb.selectFrom.mockReturnValue(makeDbChain('true'))
    mockFetch.mockResolvedValue({ ok: true })
  })

  it.each([
    { lang: 'fr' as const, reason: { kind: 'unreachable' as const }, title: 'ShipKeeper - Sondage échoué', message: 'Sondage échoué : Portainer injoignable, aucun environnement sondé' },
    { lang: 'fr' as const, reason: { kind: 'auth' as const }, title: 'ShipKeeper - Sondage échoué', message: 'Sondage échoué : Portainer a refusé la clé API (E002), aucun environnement sondé' },
    { lang: 'fr' as const, reason: { kind: 'http' as const, status: 503 }, title: 'ShipKeeper - Sondage échoué', message: 'Sondage échoué : Portainer a répondu une erreur HTTP 503, aucun environnement sondé' },
    { lang: 'en' as const, reason: { kind: 'unreachable' as const }, title: 'ShipKeeper - Scout failed', message: 'Scout failed: Portainer unreachable, no environment scouted' },
    { lang: 'en' as const, reason: { kind: 'auth' as const }, title: 'ShipKeeper - Scout failed', message: 'Scout failed: Portainer rejected the API key (E002), no environment scouted' },
    { lang: 'en' as const, reason: { kind: 'http' as const, status: 503 }, title: 'ShipKeeper - Scout failed', message: 'Scout failed: Portainer returned HTTP 503, no environment scouted' },
  ])('$reason.kind ($lang)', async ({ lang, reason, title, message }) => {
    mockEnv.DEFAULT_LANGUAGE = lang

    await sendScanFailedNotification(reason)

    expect(sentBody()).toEqual({ topic: 'shipkeeper', title, message, tags: ['rotating_light', 'docker'] })
  })

  it('ne lève jamais (envoi refusé, lecture de préférence en échec)', async () => {
    mockFetch.mockRejectedValue(new TypeError('fetch failed'))
    await expect(sendScanFailedNotification({ kind: 'unreachable' })).resolves.toBeUndefined()

    const chain = makeDbChain('true')
    chain.executeTakeFirst.mockRejectedValue(new Error('SQLITE_BUSY'))
    mockDb.selectFrom.mockReturnValue(chain)
    await expect(sendScanFailedNotification({ kind: 'auth' })).resolves.toBeUndefined()
  })

  it("n'envoie rien si ntfy est désactivé", async () => {
    mockDb.selectFrom.mockReturnValue(makeDbChain('false'))

    await sendScanFailedNotification({ kind: 'unreachable' })

    expect(mockFetch).not.toHaveBeenCalled()
  })
})

