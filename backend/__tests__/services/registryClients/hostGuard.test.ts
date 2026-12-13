import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createServer, type Server } from 'node:http'
import net, { type AddressInfo, type Socket } from 'node:net'
import { EventEmitter } from 'node:events'
import { fetch as undiciFetch } from 'undici'
import { logger } from '../../../logger'

vi.mock('node:dns/promises', () => ({
  lookup: vi.fn(),
}))

vi.mock('node:tls', async importOriginal => {
  const actual = await importOriginal<typeof import('node:tls')>()
  return { ...actual, default: { ...actual.default, connect: vi.fn() } }
})

interface FakeConnectOptions {
  protocol: string
  hostname: string
  servername?: string
  port?: string | number
}
type ConnectCallback = (err: Error | null, socket: unknown) => void
type ConnectFn = (options: FakeConnectOptions, callback: ConnectCallback) => void

// SpyAgent garde le vrai Agent (les tests HTTP réels continuent de passer) et capture son connect.
let mockCapturedConnect: ConnectFn | undefined

vi.mock('undici', async importOriginal => {
  const actual = await importOriginal<typeof import('undici')>()
  class SpyAgent extends actual.Agent {
    constructor(opts?: ConstructorParameters<typeof actual.Agent>[0]) {
      super(opts)
      mockCapturedConnect = opts?.connect as unknown as ConnectFn | undefined
    }
  }
  return { ...actual, Agent: SpyAgent }
})

import { lookup } from 'node:dns/promises'
import tls from 'node:tls'
import {
  resolveAndValidateHost,
  resetHostValidationCache,
  resetPinnedDispatcherCache,
  buildPinnedDispatcher,
  asValidatedHost,
} from '../../../services/registryClients/hostGuard'

const mockLookup = lookup as ReturnType<typeof vi.fn>
const mockTlsConnect = tls.connect as ReturnType<typeof vi.fn>

beforeEach(() => {
  vi.clearAllMocks()
  mockTlsConnect.mockReset()
  mockCapturedConnect = undefined
  resetHostValidationCache()
  resetPinnedDispatcherCache()
})

describe('resolveAndValidateHost', () => {
  it('IP publique résolue → validée, jamais rejetée', async () => {
    // 93.184.216.34 : IP publique réelle historique d'example.com - pas une plage
    // documentaire RFC 5737 (192.0.2.0/24, 198.51.100.0/24, 203.0.113.0/24 sont
    // 'reserved' pour ipaddr.js, pas 'unicast' : à éviter dans ces fixtures).
    mockLookup.mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }])

    const result = await resolveAndValidateHost('example.com')

    expect(result).toEqual({ ip: '93.184.216.34' })
  })

  it('IPv4 privée (10.0.0.5) → blocked-range', async () => {
    mockLookup.mockResolvedValueOnce([{ address: '10.0.0.5', family: 4 }])

    const result = await resolveAndValidateHost('internal.example.com')

    expect(result).toMatchObject({ rejected: true, kind: 'blocked-range' })
    expect((result as { reason: string }).reason).toContain('private')
  })

  it('link-local v4 - métadonnées cloud 169.254.169.254 → blocked-range', async () => {
    mockLookup.mockResolvedValueOnce([{ address: '169.254.169.254', family: 4 }])

    const result = await resolveAndValidateHost('metadata.example.com')

    expect(result).toMatchObject({ rejected: true, kind: 'blocked-range' })
    expect((result as { reason: string }).reason).toContain('linkLocal')
  })

  it('IPv6 unique-local (fc00::1) → blocked-range', async () => {
    mockLookup.mockResolvedValueOnce([{ address: 'fc00::1', family: 6 }])

    const result = await resolveAndValidateHost('ipv6-internal.example.com')

    expect(result).toMatchObject({ rejected: true, kind: 'blocked-range' })
  })

  it('IPv4-mappée en IPv6 (::ffff:169.254.169.254) → dépliée par ipaddr.process et bloquée comme link-local', async () => {
    mockLookup.mockResolvedValueOnce([{ address: '::ffff:169.254.169.254', family: 6 }])

    const result = await resolveAndValidateHost('mapped.example.com')

    expect(result).toMatchObject({ rejected: true, kind: 'blocked-range' })
    expect((result as { reason: string }).reason).toContain('linkLocal')
  })

  it('dns-failure (résolveur en échec) → jamais mis en cache, deux appels consécutifs re-résolvent deux fois', async () => {
    mockLookup.mockRejectedValueOnce(new Error('ETIMEOUT')).mockRejectedValueOnce(new Error('ETIMEOUT'))

    const first = await resolveAndValidateHost('flaky.example.com')
    const second = await resolveAndValidateHost('flaky.example.com')

    expect(first).toMatchObject({ rejected: true, kind: 'dns-failure' })
    expect(second).toMatchObject({ rejected: true, kind: 'dns-failure' })
    expect(mockLookup).toHaveBeenCalledTimes(2)
  })

  it('dns-lookup-empty (aucun enregistrement) → traité comme dns-failure, jamais caché', async () => {
    mockLookup.mockResolvedValueOnce([]).mockResolvedValueOnce([])

    await resolveAndValidateHost('empty.example.com')
    await resolveAndValidateHost('empty.example.com')

    expect(mockLookup).toHaveBeenCalledTimes(2)
  })

  it('cache hit sur succès dans le TTL → un seul appel dns.lookup pour deux résolutions', async () => {
    mockLookup.mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }])

    const first = await resolveAndValidateHost('cached-ok.example.com')
    const second = await resolveAndValidateHost('cached-ok.example.com')

    expect(first).toEqual(second)
    expect(mockLookup).toHaveBeenCalledTimes(1)
  })

  it('cache hit sur blocked-range dans le TTL → un seul appel dns.lookup pour deux résolutions', async () => {
    mockLookup.mockResolvedValueOnce([{ address: '192.168.1.1', family: 4 }])

    const first = await resolveAndValidateHost('cached-blocked.example.com')
    const second = await resolveAndValidateHost('cached-blocked.example.com')

    expect(first).toEqual(second)
    expect(mockLookup).toHaveBeenCalledTimes(1)
  })
})

describe('buildPinnedDispatcher - preuve anti-rebinding par requête réelle', () => {
  let server: Server
  let port: number

  beforeEach(async () => {
    server = createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain' })
      res.end('ok')
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    port = (server.address() as AddressInfo).port
  })

  afterEach(() => {
    server.close()
  })

  it("la connexion réelle cible l'IP épinglée, jamais une résolution DNS du hostname au moment de la requête", async () => {
    // 127.0.0.1 est délibérément une IP que resolveAndValidateHost rejetterait (loopback) -
    // ce test porte sur buildPinnedDispatcher seul (le connecteur), pas sur la garde
    // elle-même (déjà couverte séparément ci-dessus). On n'appelle donc PAS
    // resolveAndValidateHost ici : buildPinnedDispatcher est invoquée directement avec
    // l'IP du serveur de test local, comme le ferait ociClient.ts après une garde déjà
    // passée en amont sur un hostname réel.
    const dispatcher = buildPinnedDispatcher('127.0.0.1')

    // Le hostname utilisé dans l'URL de la requête réelle ci-dessous est un domaine
    // réservé RFC 2606 (.invalid), garanti non résolvable - si le connecteur laissait
    // net.connect résoudre lui-même ce hostname au lieu d'utiliser l'IP épinglée, la
    // requête échouerait (ENOTFOUND) avant même d'atteindre le serveur local : le test
    // échouerait pour une raison encore plus directe que le comptage d'appels ci-dessous.
    const response = await undiciFetch(`http://pinned-target.invalid:${port.toString()}/`, { dispatcher })

    expect(response.status).toBe(200)
    expect(await response.text()).toBe('ok')
    // Preuve directe de fermeture du rebinding : zéro appel dns.lookup pour toute la
    // connexion réelle - le connecteur ne consulte jamais le résolveur DNS, quel que soit
    // le hostname demandé par fetch(), puisqu'il ignore ce hostname pour la connexion
    // socket et ne l'utilise que pour servername (SNI, non exercé ici en HTTP simple).
    expect(mockLookup).not.toHaveBeenCalled()
  })

  it('un même pinnedIp retourne le même dispatcher réutilisé (pas reconstruit à chaque appel)', () => {
    const first = buildPinnedDispatcher('127.0.0.1')
    const second = buildPinnedDispatcher('127.0.0.1')

    expect(second).toBe(first)
  })

  it('resetPinnedDispatcherCache() force la reconstruction d\'un nouveau dispatcher', () => {
    const first = buildPinnedDispatcher('127.0.0.1')
    resetPinnedDispatcherCache()
    const second = buildPinnedDispatcher('127.0.0.1')

    expect(second).not.toBe(first)
  })

  it('resetPinnedDispatcherCache() ferme le dispatcher évincé (pas seulement une référence perdue)', () => {
    const dispatcher = buildPinnedDispatcher('127.0.0.1')
    const closeSpy = vi.spyOn(dispatcher, 'close').mockResolvedValue(undefined)

    resetPinnedDispatcherCache()

    expect(closeSpy).toHaveBeenCalledTimes(1)
  })

  it('dispatcher.close() qui échoue pendant une éviction est loggé en warn, ne fait jamais throw/reject vers l\'appelant', async () => {
    const dispatcher = buildPinnedDispatcher('127.0.0.1')
    const closeError = new Error('ECONNRESET during close')
    vi.spyOn(dispatcher, 'close').mockRejectedValue(closeError)
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined)

    try {
      expect(() => {
        resetPinnedDispatcherCache()
      }).not.toThrow()

      await vi.waitFor(() => {
        expect(warnSpy).toHaveBeenCalledWith(
          { err: closeError.message },
          'Failed to close evicted OCI dispatcher'
        )
      })
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('fonctionne identiquement pour family: 6 (IPv6, ::1)', async () => {
    const ipv6Server = createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain' })
      res.end('ok-v6')
    })
    await new Promise<void>(resolve => ipv6Server.listen(0, '::1', resolve))
    const ipv6Port = (ipv6Server.address() as AddressInfo).port

    try {
      const dispatcher = buildPinnedDispatcher('::1')
      const response = await undiciFetch(`http://pinned-target-v6.invalid:${ipv6Port.toString()}/`, { dispatcher })

      expect(response.status).toBe(200)
      expect(await response.text()).toBe('ok-v6')
      expect(mockLookup).not.toHaveBeenCalled()
    } finally {
      ipv6Server.close()
    }
  })
})

// Le vrai tls.connect ne rappelle jamais son callback de façon synchrone (le socket ne serait
// pas encore assigné dans buildPinnedDispatcher) : on le rappelle en microtask.
function mockTlsConnectWith(socket: EventEmitter): void {
  mockTlsConnect.mockImplementation((_opts: unknown, onConnect: () => void) => {
    queueMicrotask(onConnect)
    return socket
  })
}

describe('buildPinnedDispatcher - branche HTTPS du connecteur (mock node:tls)', () => {
  it('succès : tls.connect reçoit host=pinnedIp + servername explicite, callback undici reçoit (null, socket)', async () => {
    buildPinnedDispatcher('93.184.216.34')
    expect(mockCapturedConnect).toBeDefined()

    const fakeSocket = new EventEmitter()
    mockTlsConnectWith(fakeSocket)

    const callback = vi.fn()
    mockCapturedConnect?.(
      { protocol: 'https:', hostname: 'registry.example.com', servername: 'explicit-sni.example.com', port: '8443' },
      callback
    )

    expect(mockTlsConnect).toHaveBeenCalledWith(
      { host: '93.184.216.34', port: 8443, servername: 'explicit-sni.example.com' },
      expect.any(Function)
    )
    await vi.waitFor(() => {
      expect(callback).toHaveBeenCalledWith(null, fakeSocket)
    })
  })

  it("erreur : un event 'error' sur le socket TLS transmet (err, null) au callback undici, jamais un throw", async () => {
    buildPinnedDispatcher('93.184.216.35')
    const fakeSocket = new EventEmitter()
    mockTlsConnectWith(fakeSocket)

    const callback = vi.fn()
    mockCapturedConnect?.({ protocol: 'https:', hostname: 'registry.example.com' }, callback)
    await vi.waitFor(() => {
      expect(callback).toHaveBeenCalledWith(null, fakeSocket)
    })

    const socketError = new Error('ECONNRESET')
    expect(() => {
      fakeSocket.emit('error', socketError)
    }).not.toThrow()

    expect(callback).toHaveBeenLastCalledWith(socketError, null)
  })
})

describe('buildPinnedDispatcher - connecteur HTTP sans port explicite (branche : 80)', () => {
  it("protocole http: + port vide → net.connect reçoit le port 80 par défaut, jamais un port 0/NaN", () => {
    buildPinnedDispatcher('93.184.216.36')
    const fakeSocket = new EventEmitter()
    const netConnectSpy = vi.spyOn(net, 'connect').mockImplementation(() => fakeSocket as unknown as Socket)

    try {
      mockCapturedConnect?.({ protocol: 'http:', hostname: 'registry.example.com', port: '' }, vi.fn())

      expect(netConnectSpy).toHaveBeenCalledWith(
        expect.objectContaining({ host: '93.184.216.36', port: 80 }),
        expect.any(Function)
      )
    } finally {
      netConnectSpy.mockRestore()
    }
  })
})

describe('asValidatedHost', () => {
  it('retourne le host tel quel (identité runtime - le brandage ValidatedGenericHost est une preuve de compilation, pas une transformation)', () => {
    expect(asValidatedHost('self-hosted.example.com', { ip: '93.184.216.34' })).toBe('self-hosted.example.com')
  })
})
