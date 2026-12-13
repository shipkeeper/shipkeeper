import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { Dispatcher } from 'undici'
import type { getOciManifestDigest as GetOciManifestDigest } from '../../../services/registryClients/ociClient'

vi.mock('../../../logger', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
  },
}))

// Remplace vi.stubGlobal('fetch', mockFetch) : ociClient.ts importe désormais fetch
// nommément depuis 'undici' (jamais le fetch global) - un stub global serait
// silencieusement inerte et laisserait passer les 32 tests existants comme un
// faux-positif vert, sans jamais exercer le vrai code de production. Seul fetch est
// remplacé ; Agent (utilisé par hostGuard.ts pour construire le dispatcher épinglé) reste
// l'implémentation réelle du paquet - inoffensif ici puisque mockFetch ne l'invoque jamais.
const mockFetch = vi.fn()
vi.mock('undici', async importOriginal => {
  const actual = await importOriginal<typeof import('undici')>()
  return { ...actual, fetch: mockFetch }
})

// Garde-fou déterministe contre toute régression qui réintroduirait un appel au fetch
// global : jette immédiatement et de façon synchrone plutôt que de laisser passer une
// vraie requête réseau (voir les notes internes - un premier test manuel de ce
// garde-fou sans ce stub avait fait une vraie requête réseau vers ghcr.io, avec une
// réponse dépendant de conditions réseau non déterministes au lieu d'un échec net et
// reproductible).
vi.stubGlobal('fetch', () => {
  throw new Error('fetch global appelé - ociClient.ts doit utiliser undiciFetch (import nommé depuis undici), jamais le fetch global')
})

// hostGuard.ts (dont ociClient.ts dépend désormais pour la garde SSRF sur le realm) n'est
// pas mocké comme module - il tourne réellement, seule sa dépendance node:dns/promises est
// simulée. mockDnsLookup renvoie par défaut une IP publique neutre pour tout hostname non
// explicitement surchargé (voir beforeEach) : sans ce défaut, les 32 tests existants (qui
// ne testent pas la garde SSRF elle-même) échoueraient tous à la garde avant même
// d'atteindre leurs propres assertions.
vi.mock('node:dns/promises', () => ({
  lookup: vi.fn(),
}))

function mockResponse(status: number, headers: Record<string, string> = {}, body: unknown = {}) {
  return Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
    headers: {
      get: (key: string) => headers[key] ?? null,
    },
  } as unknown as Response)
}

// registryDispatcher est un champ obligatoire de getOciManifestDigest (garde-fou
// compile-time délibéré, voir registry.ts) - sans ce wrapper, chacun des appels ci-dessous
// devrait répéter littéralement `registryDispatcher: undefined`. Le seul test qui a besoin
// d'une vraie valeur (propagation stricte du dispatcher, plus bas) appelle
// getOciManifestDigest directement plutôt que par ce wrapper.
async function callDigest(params: Omit<Parameters<typeof GetOciManifestDigest>[0], 'registryDispatcher'>) {
  const { getOciManifestDigest } = await import('../../../services/registryClients/ociClient')
  return getOciManifestDigest({ registryDispatcher: undefined, ...params })
}

// Corps réel capturé le 2026-07-23 via appel réseau direct contre ghcr.io/v2/we-promise/sure/manifests/latest
// (voir rapport d'investigation) - pas de structure inventée pour ce scénario.
const REAL_GHCR_SURE_INDEX_BODY = {
  schemaVersion: 2,
  mediaType: 'application/vnd.oci.image.index.v1+json',
  manifests: [
    {
      mediaType: 'application/vnd.oci.image.manifest.v1+json',
      digest: 'sha256:e14a41f5b16b030208ae929d96c90433eeba7cda82211a0c234d5f7e910096c7',
      size: 2199,
      platform: { architecture: 'amd64', os: 'linux' },
    },
    {
      mediaType: 'application/vnd.oci.image.manifest.v1+json',
      digest: 'sha256:908c8b961268003e04de69057bc9b717721729d2f9e5031dce53f1cd62b5ee2c',
      size: 2199,
      platform: { architecture: 'arm64', os: 'linux' },
    },
  ],
}

// Message d'erreur réel renvoyé par GHCR (identique sur GCR à la formulation près) quand
// l'Accept header du client ne liste pas application/vnd.oci.image.manifest.v1+json alors
// que le manifest visé est justement de ce media type - capturé par appel réseau réel.
const REAL_GHCR_ACCEPT_MISMATCH_BODY = {
  errors: [{ code: 'MANIFEST_UNKNOWN', message: 'OCI manifest found, but Accept header does not support OCI manifests' }],
}

const OCI_IMAGE_MANIFEST_MEDIA_TYPE = 'application/vnd.oci.image.manifest.v1+json'

// Corps réels capturés le 2026-08-21 via appels réseau directs (voir rapport
// d'investigation "digest local via config.digest sur hôtes sans containerd image
// store") - pas de structure inventée pour ces deux fixtures.
// GET https://gcr.io/v2/cadvisor/cadvisor/manifests/sha256:9cc0da1192a4d0cd3597d16cdc3c625b8cc5636cee201f3d122c8331e1a01069
const REAL_GCR_CADVISOR_PLATFORM_MANIFEST_BODY = {
  schemaVersion: 2,
  mediaType: 'application/vnd.docker.distribution.manifest.v2+json',
  config: {
    mediaType: 'application/vnd.docker.container.image.v1+json',
    digest: 'sha256:a31688ab1366110140c0f79c130f9f6381386f1a8d9901e7d0cb41aa7bb45838',
    size: 3077,
  },
  layers: [
    { mediaType: 'application/vnd.docker.image.rootfs.diff.tar.gzip', digest: 'sha256:2d35ebdb57d9971fea0cac1582aa78935adf8058b2cc32db163c98822e5dfa1b', size: 3802452 },
  ],
}
// GET https://ghcr.io/v2/blakeblackshear/frigate/manifests/stable puis .../manifests/sha256:06e48c72...
const REAL_GHCR_FRIGATE_INDEX_BODY = {
  schemaVersion: 2,
  mediaType: 'application/vnd.oci.image.index.v1+json',
  manifests: [
    { digest: 'sha256:06e48c72f5af2887eafff09a4c53e8df9238827ae9e8df811cbdeaab1c7a4330', platform: { architecture: 'amd64', os: 'linux' } },
  ],
}
const REAL_GHCR_FRIGATE_PLATFORM_MANIFEST_BODY = {
  schemaVersion: 2,
  mediaType: 'application/vnd.oci.image.manifest.v1+json',
  config: {
    mediaType: 'application/vnd.oci.image.config.v1+json',
    digest: 'sha256:fefe344ea78b6589c5a40c146b56d23449e35cc169408f3822657b89e8a5b585',
    size: 8773,
  },
  layers: [
    { mediaType: 'application/vnd.oci.image.layer.v1.tar+gzip', digest: 'sha256:68629629b516c3cd6f5e71ffbe18e32afb1ae5b4926c92d058c0f11ef1fd58a3', size: 28237639 },
  ],
}

// Simule la vraie négociation de contenu d'un registre OCI pour la requête plateforme-
// spécifique : inspecte le header Accept réellement envoyé par fetchManifest plutôt que de
// retourner un succès inconditionnel - c'est cette inspection qui manquait dans l'ancienne
// fixture et qui laissait passer la régression Accept header en production malgré 440/440
// tests verts (voir les notes internes).
function mockContentNegotiatedManifestResponse(resolvedDigest: string) {
  return (_url: string, options: { headers: Record<string, string> }) => {
    const accept = options.headers.Accept ?? ''
    if (!accept.includes(OCI_IMAGE_MANIFEST_MEDIA_TYPE)) {
      return mockResponse(404, {}, REAL_GHCR_ACCEPT_MISMATCH_BODY)
    }
    return mockResponse(200, {
      'Content-Type': OCI_IMAGE_MANIFEST_MEDIA_TYPE,
      'Docker-Content-Digest': resolvedDigest,
    })
  }
}

describe('ociClient', () => {
  beforeEach(async () => {
    vi.clearAllMocks()
    // clearAllMocks garde les réponses mockImplementationOnce non consommées : un test qui échoue en
    // laisserait à son voisin et ferait échouer des tests sans rapport.
    mockFetch.mockReset()
    // Le cache de hostGuard.ts est un singleton PARTAGÉ - ociClient.ts en dépend
    // transitivement maintenant, donc ce fichier de test en a besoin aussi, pas
    // seulement hostGuard.test.ts (sinon un hostname déjà validé par un test précédent
    // court-circuiterait silencieusement dns.lookup dans un test suivant).
    const { resetHostValidationCache } = await import('../../../services/registryClients/hostGuard')
    resetHostValidationCache()

    const { lookup } = await import('node:dns/promises')
    ;(lookup as ReturnType<typeof vi.fn>).mockResolvedValue([{ address: '93.184.216.34', family: 4 }])
  })

  describe('getOciManifestDigest - succès nominal bout-en-bout par registre', () => {
    it('GHCR : probe 401 → parse challenge (realm+service+scope) → token → retry → digest', async () => {
      mockFetch
        .mockImplementationOnce(() =>
          mockResponse(401, {
            'WWW-Authenticate':
              'Bearer realm="https://ghcr.io/token",service="ghcr.io",scope="repository:myorg/myimage:pull"',
          })
        )
        .mockImplementationOnce(() => mockResponse(200, {}, { token: 'ghcr-anon-token' }))
        .mockImplementationOnce(() => mockResponse(200, { 'Docker-Content-Digest': 'sha256:ghcr111' }))

      const result = await callDigest({ registryHost: 'ghcr.io', repository: 'myorg/myimage', tag: 'latest' })

      expect(result).toEqual({ digest: 'sha256:ghcr111', configDigest: null, tagDigest: 'sha256:ghcr111', fetchFailed: false, errorKind: null })

      const tokenCallUrl = mockFetch.mock.calls[1][0] as string
      expect(tokenCallUrl).toContain('https://ghcr.io/token?')
      expect(tokenCallUrl).toContain('service=ghcr.io')
      expect(tokenCallUrl).toContain('scope=repository%3Amyorg%2Fmyimage%3Apull')

      const retryHeaders = mockFetch.mock.calls[2][1].headers as Record<string, string>
      expect(retryHeaders.Authorization).toBe('Bearer ghcr-anon-token')
    })

    it('GCR : challenge sans scope → scope synthétisé "repository:{repo}:pull"', async () => {
      mockFetch
        .mockImplementationOnce(() =>
          mockResponse(401, { 'WWW-Authenticate': 'Bearer realm="https://gcr.io/v2/token",service="gcr.io"' })
        )
        .mockImplementationOnce(() => mockResponse(200, {}, { token: 'gcr-anon-token' }))
        .mockImplementationOnce(() => mockResponse(200, { 'Docker-Content-Digest': 'sha256:gcr222' }))

      const result = await callDigest({ registryHost: 'gcr.io', repository: 'myproject/myimage', tag: 'v1' })

      expect(result).toEqual({ digest: 'sha256:gcr222', configDigest: null, tagDigest: 'sha256:gcr222', fetchFailed: false, errorKind: null })

      const tokenCallUrl = mockFetch.mock.calls[1][0] as string
      expect(tokenCallUrl).toContain('scope=repository%3Amyproject%2Fmyimage%3Apull')
    })

    it('Quay : succès nominal bout-en-bout', async () => {
      mockFetch
        .mockImplementationOnce(() =>
          mockResponse(401, { 'WWW-Authenticate': 'Bearer realm="https://quay.io/v2/auth",service="quay.io"' })
        )
        .mockImplementationOnce(() => mockResponse(200, {}, { token: 'quay-anon-token' }))
        .mockImplementationOnce(() => mockResponse(200, { 'Docker-Content-Digest': 'sha256:quay333' }))

      const result = await callDigest({ registryHost: 'quay.io', repository: 'myorg/myimage', tag: 'latest' })

      expect(result).toEqual({ digest: 'sha256:quay333', configDigest: null, tagDigest: 'sha256:quay333', fetchFailed: false, errorKind: null })
    })
  })

  it('200 immédiat sur le probe (aucune auth nécessaire) → digest retourné directement', async () => {
    mockFetch.mockImplementationOnce(() => mockResponse(200, { 'Docker-Content-Digest': 'sha256:noauth' }))

    const result = await callDigest({ registryHost: 'ghcr.io', repository: 'myorg/public', tag: 'latest' })

    expect(result).toEqual({ digest: 'sha256:noauth', configDigest: null, tagDigest: 'sha256:noauth', fetchFailed: false, errorKind: null })
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  // D1 (chantier "digest local via config.digest sur hôtes sans containerd image store",
  // rapport d'investigation host-c du 2026-08-21) : config.digest doit être extrait du
  // corps déjà reçu, sans appel réseau supplémentaire, sur les deux chemins possibles.
  it('config.digest extrait du corps déjà reçu - manifest direct (GCR cadvisor, fixture réelle, pas d\'index)', async () => {
    mockFetch.mockImplementationOnce(() =>
      mockResponse(
        200,
        {
          'Content-Type': 'application/vnd.docker.distribution.manifest.v2+json',
          'Docker-Content-Digest': 'sha256:9cc0da1192a4d0cd3597d16cdc3c625b8cc5636cee201f3d122c8331e1a01069',
        },
        REAL_GCR_CADVISOR_PLATFORM_MANIFEST_BODY
      )
    )

    const result = await callDigest({ registryHost: 'gcr.io', repository: 'cadvisor/cadvisor', tag: 'latest' })

    expect(result).toEqual({
      digest: 'sha256:9cc0da1192a4d0cd3597d16cdc3c625b8cc5636cee201f3d122c8331e1a01069',
      configDigest: 'sha256:a31688ab1366110140c0f79c130f9f6381386f1a8d9901e7d0cb41aa7bb45838',
      tagDigest: 'sha256:9cc0da1192a4d0cd3597d16cdc3c625b8cc5636cee201f3d122c8331e1a01069', fetchFailed: false,
      errorKind: null,
    })
    // Une seule requête réseau - le corps de la réponse déjà reçue au probe est réutilisé,
    // pas un second appel pour aller chercher config.digest (voir rapport d'investigation).
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it('config.digest extrait du corps déjà reçu - index puis manifest plateforme-spécifique (GHCR frigate, fixtures réelles)', async () => {
    mockFetch
      .mockImplementationOnce(() =>
        mockResponse(401, { 'WWW-Authenticate': 'Bearer realm="https://ghcr.io/token",service="ghcr.io"' })
      )
      .mockImplementationOnce(() => mockResponse(200, {}, { token: 'ghcr-anon-token' }))
      .mockImplementationOnce(() =>
        mockResponse(200, { 'Content-Type': 'application/vnd.oci.image.index.v1+json' }, REAL_GHCR_FRIGATE_INDEX_BODY)
      )
      .mockImplementationOnce(() =>
        mockResponse(
          200,
          {
            'Content-Type': 'application/vnd.oci.image.manifest.v1+json',
            'Docker-Content-Digest': 'sha256:06e48c72f5af2887eafff09a4c53e8df9238827ae9e8df811cbdeaab1c7a4330',
          },
          REAL_GHCR_FRIGATE_PLATFORM_MANIFEST_BODY
        )
      )

    const result = await callDigest({
      registryHost: 'ghcr.io',
      repository: 'blakeblackshear/frigate',
      tag: 'stable',
      platform: { architecture: 'amd64', os: 'linux' },
    })

    expect(result).toEqual({
      digest: 'sha256:06e48c72f5af2887eafff09a4c53e8df9238827ae9e8df811cbdeaab1c7a4330',
      configDigest: 'sha256:fefe344ea78b6589c5a40c146b56d23449e35cc169408f3822657b89e8a5b585',
      tagDigest: null, fetchFailed: false,
      errorKind: null,
    })
  })

  it('propagation stricte du dispatcher aux 3 sites fetchManifest (probe, retry, plateforme-spécifique) - jamais confondu avec tokenDispatcher, jamais perdu en route', async () => {
    mockFetch
      .mockImplementationOnce(() =>
        mockResponse(401, { 'WWW-Authenticate': 'Bearer realm="https://ghcr.io/token",service="ghcr.io"' })
      )
      .mockImplementationOnce(() => mockResponse(200, {}, { token: 'ghcr-anon-token' }))
      .mockImplementationOnce(() =>
        mockResponse(200, { 'Content-Type': 'application/vnd.oci.image.index.v1+json' }, REAL_GHCR_FRIGATE_INDEX_BODY)
      )
      .mockImplementationOnce(() =>
        mockResponse(
          200,
          {
            'Content-Type': 'application/vnd.oci.image.manifest.v1+json',
            'Docker-Content-Digest': 'sha256:06e48c72f5af2887eafff09a4c53e8df9238827ae9e8df811cbdeaab1c7a4330',
          },
          REAL_GHCR_FRIGATE_PLATFORM_MANIFEST_BODY
        )
      )

    // Objet sentinelle distinct - jamais construit par le code de production, jamais égal
    // par référence à quoi que ce soit d'autre. S'il réapparaît là où le tokenDispatcher
    // est attendu (ou l'inverse), c'est une confusion réelle, pas une coïncidence de mock.
    const registryDispatcherSentinel = { marker: 'registry-dispatcher-sentinel' } as unknown as Dispatcher

    const { getOciManifestDigest } = await import('../../../services/registryClients/ociClient')
    const result = await getOciManifestDigest({
      registryHost: 'ghcr.io',
      repository: 'blakeblackshear/frigate',
      tag: 'stable',
      platform: { architecture: 'amd64', os: 'linux' },
      registryDispatcher: registryDispatcherSentinel,
    })

    expect(result.errorKind).toBeNull()
    expect(mockFetch).toHaveBeenCalledTimes(4)

    const dispatcherAt = (callIndex: number) =>
      (mockFetch.mock.calls[callIndex][1] as { dispatcher?: Dispatcher }).dispatcher

    // Site 1/3 - probe anonyme initial.
    expect(dispatcherAt(0)).toBe(registryDispatcherSentinel)
    // Appel de token (position 1) : reçoit tokenDispatcher, construit en interne par
    // resolveAndValidateHost + buildPinnedDispatcher - jamais le sentinelle registry, et
    // jamais undefined (la garde SSRF sur le realm est passée puisque errorKind est null).
    const tokenDispatcher = dispatcherAt(1)
    expect(tokenDispatcher).toBeDefined()
    expect(tokenDispatcher).not.toBe(registryDispatcherSentinel)
    // Site 2/3 - retry manifest (renvoie l'index multi-plateforme).
    expect(dispatcherAt(2)).toBe(registryDispatcherSentinel)
    // Site 3/3 - manifeste plateforme-spécifique, DANS extractManifestDigest : c'était le
    // site historiquement non câblé (tour précédent) - la vérification critique de ce test.
    expect(dispatcherAt(3)).toBe(registryDispatcherSentinel)
  })

  it('config.digest absent du corps (parse échoue) → configDigest: null, mais le digest du header reste intact (jamais un catch silencieux - logger.warn appelé)', async () => {
    mockFetch.mockImplementationOnce(() => ({
      ok: true,
      status: 200,
      json: () => Promise.reject(new Error('Unexpected end of JSON input')),
      headers: { get: (key: string) => (key === 'Docker-Content-Digest' ? 'sha256:headeronly' : null) },
    }))

    const { logger } = await import('../../../logger')
    const result = await callDigest({ registryHost: 'ghcr.io', repository: 'myorg/public', tag: 'latest' })

    expect(result).toEqual({ digest: 'sha256:headeronly', configDigest: null, tagDigest: 'sha256:headeronly', fetchFailed: false, errorKind: null })
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ registryHost: 'ghcr.io', repository: 'myorg/public' }),
      expect.stringContaining('config.digest')
    )
  })

  it('challenge malformé/absent après un 401 (cas GHCR DENIED) → errorKind malformed-challenge, distinct de not-found/network-error', async () => {
    mockFetch.mockImplementationOnce(() => mockResponse(401, {}))

    const result = await callDigest({ registryHost: 'ghcr.io', repository: 'myorg/myimage', tag: 'latest' })

    expect(result).toEqual({ digest: null, configDigest: null, fetchFailed: true, errorKind: 'malformed-challenge' })
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it('réponse token avec access_token au lieu de token → accepté indifféremment', async () => {
    mockFetch
      .mockImplementationOnce(() =>
        mockResponse(401, { 'WWW-Authenticate': 'Bearer realm="https://quay.io/v2/auth",service="quay.io"' })
      )
      .mockImplementationOnce(() => mockResponse(200, {}, { access_token: 'quay-access-token' }))
      .mockImplementationOnce(() => mockResponse(200, { 'Docker-Content-Digest': 'sha256:accesstok' }))

    const result = await callDigest({ registryHost: 'quay.io', repository: 'myorg/myimage', tag: 'latest' })

    expect(result).toEqual({ digest: 'sha256:accesstok', configDigest: null, tagDigest: 'sha256:accesstok', fetchFailed: false, errorKind: null })
    const retryHeaders = mockFetch.mock.calls[2][1].headers as Record<string, string>
    expect(retryHeaders.Authorization).toBe('Bearer quay-access-token')
  })

  it('404 sur le probe direct (repository introuvable) → errorKind not-found, fetchFailed: false', async () => {
    mockFetch.mockImplementationOnce(() => mockResponse(404))

    const result = await callDigest({ registryHost: 'gcr.io', repository: 'myorg/does-not-exist', tag: 'latest' })

    expect(result).toEqual({ digest: null, configDigest: null, fetchFailed: false, errorKind: 'not-found' })
  })

  it('404 après retry authentifié → errorKind not-found', async () => {
    mockFetch
      .mockImplementationOnce(() =>
        mockResponse(401, { 'WWW-Authenticate': 'Bearer realm="https://quay.io/v2/auth",service="quay.io"' })
      )
      .mockImplementationOnce(() => mockResponse(200, {}, { token: 'quay-anon-token' }))
      .mockImplementationOnce(() => mockResponse(404))

    const result = await callDigest({ registryHost: 'quay.io', repository: 'myorg/gone', tag: 'latest' })

    expect(result).toEqual({ digest: null, configDigest: null, fetchFailed: false, errorKind: 'not-found' })
  })

  it('challenge présent mais sans realm parsable → errorKind malformed-challenge (distinct d\'un header totalement absent)', async () => {
    mockFetch.mockImplementationOnce(() => mockResponse(401, { 'WWW-Authenticate': 'Bearer error="insufficient_scope"' }))

    const result = await callDigest({ registryHost: 'ghcr.io', repository: 'myorg/myimage', tag: 'latest' })

    expect(result).toEqual({ digest: null, configDigest: null, fetchFailed: true, errorKind: 'malformed-challenge' })
  })

  it('endpoint token répond en échec HTTP transitoire (500) → errorKind network-error', async () => {
    mockFetch
      .mockImplementationOnce(() =>
        mockResponse(401, { 'WWW-Authenticate': 'Bearer realm="https://ghcr.io/token",service="ghcr.io"' })
      )
      .mockImplementationOnce(() => mockResponse(500))

    const result = await callDigest({ registryHost: 'ghcr.io', repository: 'myorg/myimage', tag: 'latest' })

    expect(result).toEqual({ digest: null, configDigest: null, fetchFailed: true, errorKind: 'network-error' })
  })

  // Réponse relevée le 2026-11-08 sur ghcr.io et gcr.io pour un dépôt inexistant : jeton anonyme
  // 403 DENIED. Absent ou privé - une réponse du registre, pas une panne.
  it('jeton anonyme refusé (403 DENIED, GHCR/GCR sur dépôt inexistant) → errorKind access-denied, fetchFailed false', async () => {
    mockFetch
      .mockImplementationOnce(() =>
        mockResponse(401, { 'WWW-Authenticate': 'Bearer realm="https://ghcr.io/token",service="ghcr.io"' })
      )
      .mockImplementationOnce(() => mockResponse(403, {}, { errors: [{ code: 'DENIED', message: 'requested access to the resource is denied' }] }))

    const result = await callDigest({ registryHost: 'ghcr.io', repository: 'myorg/myimage', tag: 'latest' })

    expect(result).toEqual({ digest: null, configDigest: null, fetchFailed: false, errorKind: 'access-denied' })
  })

  it('jeton anonyme refusé en 401 → errorKind access-denied (même réponse que 403)', async () => {
    mockFetch
      .mockImplementationOnce(() =>
        mockResponse(401, { 'WWW-Authenticate': 'Bearer realm="https://ghcr.io/token",service="ghcr.io"' })
      )
      .mockImplementationOnce(() => mockResponse(401))

    const result = await callDigest({ registryHost: 'ghcr.io', repository: 'myorg/myimage', tag: 'latest' })

    expect(result).toEqual({ digest: null, configDigest: null, fetchFailed: false, errorKind: 'access-denied' })
  })

  // Docker Hub, identifiants invalides (relevé le 2026-11-08) : 401 « incorrect username or password »
  // sur le point de jeton. Une erreur de configuration, pas une absence.
  it('identifiants envoyés et rejetés par le point de jeton (401) → errorKind auth-failed, fetchFailed true', async () => {
    mockFetch
      .mockImplementationOnce(() =>
        mockResponse(401, { 'WWW-Authenticate': 'Bearer realm="https://auth.docker.io/token",service="registry.docker.io"' })
      )
      .mockImplementationOnce(() => mockResponse(401, {}, { details: 'incorrect username or password' }))

    const result = await callDigest({
      registryHost: 'registry-1.docker.io',
      repository: 'myuser/private-app',
      tag: 'latest',
      tokenCredentials: { username: 'myuser', password: 'wrong' },
    })

    expect(result).toEqual({ digest: null, configDigest: null, fetchFailed: true, errorKind: 'auth-failed' })
  })

  it('réponse token 200 mais sans token ni access_token → errorKind malformed-challenge (réponse reçue mais inexploitable, pas une panne réseau)', async () => {
    mockFetch
      .mockImplementationOnce(() =>
        mockResponse(401, { 'WWW-Authenticate': 'Bearer realm="https://ghcr.io/token",service="ghcr.io"' })
      )
      .mockImplementationOnce(() => mockResponse(200, {}, {}))

    const result = await callDigest({ registryHost: 'ghcr.io', repository: 'myorg/myimage', tag: 'latest' })

    expect(result).toEqual({ digest: null, configDigest: null, fetchFailed: true, errorKind: 'malformed-challenge' })
  })

  it('statut inattendu sur le probe (ni 200, ni 401, ni 404) → errorKind network-error', async () => {
    mockFetch.mockImplementationOnce(() => mockResponse(503))

    const result = await callDigest({ registryHost: 'ghcr.io', repository: 'myorg/myimage', tag: 'latest' })

    expect(result).toEqual({ digest: null, configDigest: null, fetchFailed: true, errorKind: 'network-error' })
  })

  it('statut inattendu sur le retry authentifié (ni 200, ni 401, ni 404) → errorKind network-error', async () => {
    mockFetch
      .mockImplementationOnce(() =>
        mockResponse(401, { 'WWW-Authenticate': 'Bearer realm="https://ghcr.io/token",service="ghcr.io"' })
      )
      .mockImplementationOnce(() => mockResponse(200, {}, { token: 'ghcr-anon-token' }))
      .mockImplementationOnce(() => mockResponse(500))

    const result = await callDigest({ registryHost: 'ghcr.io', repository: 'myorg/myimage', tag: 'latest' })

    expect(result).toEqual({ digest: null, configDigest: null, fetchFailed: true, errorKind: 'network-error' })
  })

  it('multi-arch : requête manifest de la plateforme spécifique échoue → errorKind network-error', async () => {
    mockFetch
      .mockImplementationOnce(() =>
        mockResponse(401, { 'WWW-Authenticate': 'Bearer realm="https://ghcr.io/token",service="ghcr.io"' })
      )
      .mockImplementationOnce(() => mockResponse(200, {}, { token: 'ghcr-anon-token' }))
      .mockImplementationOnce(() =>
        mockResponse(
          200,
          { 'Content-Type': 'application/vnd.oci.image.index.v1+json' },
          { manifests: [{ digest: 'sha256:arm64digest', platform: { architecture: 'arm64', os: 'linux' } }] }
        )
      )
      .mockImplementationOnce(() => mockResponse(500))

    const result = await callDigest({
      registryHost: 'ghcr.io',
      repository: 'myorg/multiarch',
      tag: 'latest',
      platform: { architecture: 'arm64', os: 'linux' },
    })

    expect(result).toEqual({ digest: null, configDigest: null, fetchFailed: true, errorKind: 'network-error' })
  })

  it('timeout / erreur réseau (fetch rejette) → errorKind network-error, fetchFailed: true', async () => {
    mockFetch.mockImplementationOnce(() => Promise.reject(new Error('ETIMEDOUT')))

    const result = await callDigest({ registryHost: 'ghcr.io', repository: 'myorg/myimage', tag: 'latest' })

    expect(result).toEqual({ digest: null, configDigest: null, fetchFailed: true, errorKind: 'network-error' })
  })

  // Docker Hub (library/shipkeeper:test, relevé le 2026-11-08) et Quay sur dépôt inexistant : jeton
  // 200, puis manifeste 401 (Docker Hub : error="insufficient_scope").
  it.each([
    { title: 'anonyme', tokenCredentials: undefined },
    { title: 'avec identifiants valides (dépôt absent ou non lisible pour ce compte)', tokenCredentials: { username: 'myuser', password: 'mytoken' } },
  ])('jeton obtenu mais manifeste toujours 401 (insufficient_scope), $title → errorKind access-denied, fetchFailed false', async ({ tokenCredentials }) => {
    mockFetch
      .mockImplementationOnce(() =>
        mockResponse(401, {
          'WWW-Authenticate': 'Bearer realm="https://auth.docker.io/token",service="registry.docker.io",scope="repository:library/shipkeeper:pull"',
        })
      )
      .mockImplementationOnce(() => mockResponse(200, {}, { token: 'insufficient-scope-token' }))
      .mockImplementationOnce(() =>
        mockResponse(401, {
          'WWW-Authenticate': 'Bearer realm="https://auth.docker.io/token",service="registry.docker.io",scope="repository:library/shipkeeper:pull",error="insufficient_scope"',
        })
      )

    const result = await callDigest({ registryHost: 'registry-1.docker.io', repository: 'library/shipkeeper', tag: 'test', tokenCredentials })

    expect(result).toEqual({ digest: null, configDigest: null, fetchFailed: false, errorKind: 'access-denied' })
  })

  it('multi-arch : manifest list → résout le digest de la plateforme arm64/linux demandée', async () => {
    mockFetch
      .mockImplementationOnce(() =>
        mockResponse(401, { 'WWW-Authenticate': 'Bearer realm="https://ghcr.io/token",service="ghcr.io"' })
      )
      .mockImplementationOnce(() => mockResponse(200, {}, { token: 'ghcr-anon-token' }))
      .mockImplementationOnce(() =>
        mockResponse(
          200,
          { 'Content-Type': 'application/vnd.oci.image.index.v1+json' },
          {
            manifests: [
              { digest: 'sha256:amd64digest', platform: { architecture: 'amd64', os: 'linux' } },
              { digest: 'sha256:arm64digest', platform: { architecture: 'arm64', os: 'linux' } },
            ],
          }
        )
      )
      .mockImplementationOnce(() => mockResponse(200, { 'Docker-Content-Digest': 'sha256:arm64resolved' }))

    const result = await callDigest({
      registryHost: 'ghcr.io',
      repository: 'myorg/multiarch',
      tag: 'latest',
      platform: { architecture: 'arm64', os: 'linux' },
    })

    expect(result).toEqual({ digest: 'sha256:arm64resolved', configDigest: null, tagDigest: null, fetchFailed: false, errorKind: null })
    expect(mockFetch).toHaveBeenCalledTimes(4)

    const platformManifestUrl = mockFetch.mock.calls[3][0] as string
    expect(platformManifestUrl).toBe('https://ghcr.io/v2/myorg/multiarch/manifests/sha256:arm64digest')
    const platformHeaders = mockFetch.mock.calls[3][1].headers as Record<string, string>
    expect(platformHeaders.Authorization).toBe('Bearer ghcr-anon-token')
  })

  it('multi-arch OCI natif (régression GHCR/GCR réelle) : index dont les entrées sont mediaType oci.image.manifest.v1+json → digest résolu via la vraie négociation de contenu, échoue si Accept omet ce media type', async () => {
    mockFetch
      .mockImplementationOnce(() =>
        mockResponse(401, { 'WWW-Authenticate': 'Bearer realm="https://ghcr.io/token",service="ghcr.io"' })
      )
      .mockImplementationOnce(() => mockResponse(200, {}, { token: 'ghcr-anon-token' }))
      .mockImplementationOnce(() =>
        mockResponse(200, { 'Content-Type': 'application/vnd.oci.image.index.v1+json' }, REAL_GHCR_SURE_INDEX_BODY)
      )
      .mockImplementationOnce(
        mockContentNegotiatedManifestResponse(
          'sha256:e14a41f5b16b030208ae929d96c90433eeba7cda82211a0c234d5f7e910096c7'
        )
      )

    const result = await callDigest({
      registryHost: 'ghcr.io',
      repository: 'we-promise/sure',
      tag: 'latest',
      platform: { architecture: 'amd64', os: 'linux' },
    })

    // Si application/vnd.oci.image.manifest.v1+json disparaît un jour de ACCEPT_HEADER,
    // mockContentNegotiatedManifestResponse renvoie le vrai 404 GHCR et ce test échoue.
    expect(result).toEqual({
      digest: 'sha256:e14a41f5b16b030208ae929d96c90433eeba7cda82211a0c234d5f7e910096c7',
      configDigest: null,
      tagDigest: null, fetchFailed: false,
      errorKind: null,
    })
  })

  it('multi-arch : entrées attestation-manifest (platform architecture/os "unknown", cas réel GHCR netalertx) ignorées par la sélection de plateforme', async () => {
    const indexWithAttestations = {
      schemaVersion: 2,
      mediaType: 'application/vnd.oci.image.index.v1+json',
      manifests: [
        {
          mediaType: 'application/vnd.oci.image.manifest.v1+json',
          digest: 'sha256:d28b82750dd9469a6e92ad5614bd65809cecac71740cd5e33dde9cb62c0f7040',
          size: 2581,
          platform: { architecture: 'amd64', os: 'linux' },
        },
        {
          mediaType: 'application/vnd.oci.image.manifest.v1+json',
          digest: 'sha256:99e887fecf18cf453661ae59a0e77e422223bfad27765610236a1ec18477fc65',
          size: 2581,
          platform: { architecture: 'arm64', os: 'linux' },
        },
        {
          mediaType: 'application/vnd.oci.image.manifest.v1+json',
          digest: 'sha256:0329898bfc60615ec6eeffc9d450dff1ba1b50984b1b9299c3946866f7fbfab3',
          size: 565,
          annotations: {
            'vnd.docker.reference.digest': 'sha256:d28b82750dd9469a6e92ad5614bd65809cecac71740cd5e33dde9cb62c0f7040',
            'vnd.docker.reference.type': 'attestation-manifest',
          },
          platform: { architecture: 'unknown', os: 'unknown' },
        },
      ],
    }

    mockFetch
      .mockImplementationOnce(() =>
        mockResponse(401, { 'WWW-Authenticate': 'Bearer realm="https://ghcr.io/token",service="ghcr.io"' })
      )
      .mockImplementationOnce(() => mockResponse(200, {}, { token: 'ghcr-anon-token' }))
      .mockImplementationOnce(() =>
        mockResponse(200, { 'Content-Type': 'application/vnd.oci.image.index.v1+json' }, indexWithAttestations)
      )
      .mockImplementationOnce(
        mockContentNegotiatedManifestResponse(
          'sha256:d28b82750dd9469a6e92ad5614bd65809cecac71740cd5e33dde9cb62c0f7040'
        )
      )

    const result = await callDigest({
      registryHost: 'ghcr.io',
      repository: 'jokob-sk/netalertx',
      tag: 'latest',
      platform: { architecture: 'amd64', os: 'linux' },
    })

    expect(result).toEqual({
      digest: 'sha256:d28b82750dd9469a6e92ad5614bd65809cecac71740cd5e33dde9cb62c0f7040',
      configDigest: null,
      tagDigest: null, fetchFailed: false,
      errorKind: null,
    })

    const platformManifestUrl = mockFetch.mock.calls[3][0] as string
    expect(platformManifestUrl).toBe(
      'https://ghcr.io/v2/jokob-sk/netalertx/manifests/sha256:d28b82750dd9469a6e92ad5614bd65809cecac71740cd5e33dde9cb62c0f7040'
    )
  })

  it('multi-arch : digest annoncé par l\'index introuvable à l\'étape plateforme-spécifique (404) → errorKind not-found, fetchFailed: false, PAS network-error', async () => {
    mockFetch
      .mockImplementationOnce(() =>
        mockResponse(401, { 'WWW-Authenticate': 'Bearer realm="https://ghcr.io/token",service="ghcr.io"' })
      )
      .mockImplementationOnce(() => mockResponse(200, {}, { token: 'ghcr-anon-token' }))
      .mockImplementationOnce(() =>
        mockResponse(
          200,
          { 'Content-Type': 'application/vnd.oci.image.index.v1+json' },
          { manifests: [{ digest: 'sha256:arm64digest', platform: { architecture: 'arm64', os: 'linux' } }] }
        )
      )
      .mockImplementationOnce(() => mockResponse(404, {}, { errors: [{ code: 'MANIFEST_UNKNOWN', message: 'manifest unknown' }] }))

    const { logger } = await import('../../../logger')
    const result = await callDigest({
      registryHost: 'ghcr.io',
      repository: 'myorg/multiarch',
      tag: 'latest',
      platform: { architecture: 'arm64', os: 'linux' },
    })

    expect(result).toEqual({ digest: null, configDigest: null, fetchFailed: false, errorKind: 'not-found' })
    expect(logger.warn).not.toHaveBeenCalled()
  })

  it('multi-arch : plateforme demandée absente de la liste → fallback sur le Docker-Content-Digest de la réponse initiale', async () => {
    mockFetch
      .mockImplementationOnce(() =>
        mockResponse(401, { 'WWW-Authenticate': 'Bearer realm="https://ghcr.io/token",service="ghcr.io"' })
      )
      .mockImplementationOnce(() => mockResponse(200, {}, { token: 'ghcr-anon-token' }))
      .mockImplementationOnce(() =>
        mockResponse(
          200,
          {
            'Content-Type': 'application/vnd.docker.distribution.manifest.list.v2+json',
            'Docker-Content-Digest': 'sha256:listfallback',
          },
          { manifests: [{ digest: 'sha256:amd64digest', platform: { architecture: 'amd64', os: 'linux' } }] }
        )
      )

    const result = await callDigest({
      registryHost: 'ghcr.io',
      repository: 'myorg/multiarch',
      tag: 'latest',
      platform: { architecture: 'arm64', os: 'linux' },
    })

    expect(result).toEqual({ digest: 'sha256:listfallback', configDigest: null, tagDigest: 'sha256:listfallback', fetchFailed: false, errorKind: null })
    expect(mockFetch).toHaveBeenCalledTimes(3)
  })

  describe('errorKind rate-limit (429) - nouveau, distinct de network-error', () => {
    it('429 sur le probe anonyme initial → errorKind rate-limit, fetchFailed: true, log INFO (pas WARN)', async () => {
      mockFetch.mockImplementationOnce(() => mockResponse(429))

      const { logger } = await import('../../../logger')
      const result = await callDigest({ registryHost: 'ghcr.io', repository: 'myorg/myimage', tag: 'latest' })

      expect(result).toEqual({ digest: null, configDigest: null, fetchFailed: true, errorKind: 'rate-limit', rateLimit: { retryAfterMs: null, windowMs: null } })
      expect(logger.info).toHaveBeenCalled()
      expect(logger.warn).not.toHaveBeenCalled()
    })

    it('429 sur l\'endpoint token → errorKind rate-limit, PAS network-error', async () => {
      mockFetch
        .mockImplementationOnce(() =>
          mockResponse(401, { 'WWW-Authenticate': 'Bearer realm="https://ghcr.io/token",service="ghcr.io"' })
        )
        .mockImplementationOnce(() => mockResponse(429))

      const result = await callDigest({ registryHost: 'ghcr.io', repository: 'myorg/myimage', tag: 'latest' })

      expect(result).toEqual({ digest: null, configDigest: null, fetchFailed: true, errorKind: 'rate-limit', rateLimit: { retryAfterMs: null, windowMs: null } })
    })

    it('429 sur le retry manifest authentifié → errorKind rate-limit', async () => {
      mockFetch
        .mockImplementationOnce(() =>
          mockResponse(401, { 'WWW-Authenticate': 'Bearer realm="https://ghcr.io/token",service="ghcr.io"' })
        )
        .mockImplementationOnce(() => mockResponse(200, {}, { token: 'ghcr-anon-token' }))
        .mockImplementationOnce(() => mockResponse(429))

      const result = await callDigest({ registryHost: 'ghcr.io', repository: 'myorg/myimage', tag: 'latest' })

      expect(result).toEqual({ digest: null, configDigest: null, fetchFailed: true, errorKind: 'rate-limit', rateLimit: { retryAfterMs: null, windowMs: null } })
    })

    it('429 sur la requête manifest plateforme-spécifique (multi-arch) → errorKind rate-limit', async () => {
      mockFetch
        .mockImplementationOnce(() =>
          mockResponse(401, { 'WWW-Authenticate': 'Bearer realm="https://ghcr.io/token",service="ghcr.io"' })
        )
        .mockImplementationOnce(() => mockResponse(200, {}, { token: 'ghcr-anon-token' }))
        .mockImplementationOnce(() =>
          mockResponse(
            200,
            { 'Content-Type': 'application/vnd.oci.image.index.v1+json' },
            { manifests: [{ digest: 'sha256:arm64digest', platform: { architecture: 'arm64', os: 'linux' } }] }
          )
        )
        .mockImplementationOnce(() => mockResponse(429))

      const result = await callDigest({
        registryHost: 'ghcr.io',
        repository: 'myorg/multiarch',
        tag: 'latest',
        platform: { architecture: 'arm64', os: 'linux' },
      })

      expect(result).toEqual({ digest: null, configDigest: null, fetchFailed: true, errorKind: 'rate-limit', rateLimit: { retryAfterMs: null, windowMs: null } })
    })
  })

  describe('HEAD d\'abord - empreinte du tag comparée par HEAD, GET seulement si elle change ou manque', () => {
    const INDEX_DIGEST = 'sha256:frigate-index'
    const PLATFORM_DIGEST = 'sha256:06e48c72f5af2887eafff09a4c53e8df9238827ae9e8df811cbdeaab1c7a4330'
    const CONFIG_DIGEST = 'sha256:fefe344ea78b6589c5a40c146b56d23449e35cc169408f3822657b89e8a5b585'
    const KNOWN = { tagDigest: INDEX_DIGEST, digest: PLATFORM_DIGEST, configDigest: CONFIG_DIGEST }
    const GHCR_CHALLENGE = 'Bearer realm="https://ghcr.io/token",service="ghcr.io"'

    type Call = [string, { method?: string; headers: Record<string, string> }]
    const calls = () => mockFetch.mock.calls as Call[]
    // Requêtes vers une URL de manifeste (hors demande de jeton), avec leur méthode.
    const manifestRequests = () => calls()
      .filter(([url]) => url.includes('/manifests/'))
      .map(([url, options]) => `${options.method ?? 'GET'} ${url.slice(url.indexOf('/manifests/') + '/manifests/'.length)}`)

    function mockAuthenticatedHead(headHeaders: Record<string, string>) {
      mockFetch
        .mockImplementationOnce(() => mockResponse(401, { 'WWW-Authenticate': GHCR_CHALLENGE }))
        .mockImplementationOnce(() => mockResponse(200, {}, { token: 'ghcr-anon-token' }))
        .mockImplementationOnce(() => mockResponse(200, headHeaders))
    }

    function mockFullIndexResolution(indexDigest: string) {
      mockFetch
        .mockImplementationOnce(() =>
          mockResponse(200, { 'Content-Type': 'application/vnd.oci.image.index.v1+json', 'Docker-Content-Digest': indexDigest }, REAL_GHCR_FRIGATE_INDEX_BODY)
        )
        .mockImplementationOnce(() =>
          mockResponse(200, { 'Content-Type': OCI_IMAGE_MANIFEST_MEDIA_TYPE, 'Docker-Content-Digest': PLATFORM_DIGEST }, REAL_GHCR_FRIGATE_PLATFORM_MANIFEST_BODY)
        )
    }

    const frigate = (known?: typeof KNOWN) => callDigest({
      registryHost: 'ghcr.io', repository: 'blakeblackshear/frigate', tag: 'stable', platform: { architecture: 'amd64', os: 'linux' }, known,
    })

    it('image multi-arch inchangée → aucun GET de manifeste (ni index ni plateforme), empreintes de plateforme et de config en cache réutilisées', async () => {
      mockAuthenticatedHead({ 'Content-Type': 'application/vnd.oci.image.index.v1+json', 'Docker-Content-Digest': INDEX_DIGEST })

      const result = await frigate(KNOWN)

      expect(result).toEqual({ digest: PLATFORM_DIGEST, configDigest: CONFIG_DIGEST, tagDigest: INDEX_DIGEST, fetchFailed: false, errorKind: null })
      expect(manifestRequests()).toEqual(['HEAD stable', 'HEAD stable'])
    })

    it('image multi-arch modifiée → GET de l\'index puis du manifeste de plateforme, nouvelle empreinte du tag', async () => {
      mockAuthenticatedHead({ 'Content-Type': 'application/vnd.oci.image.index.v1+json', 'Docker-Content-Digest': 'sha256:frigate-index-new' })
      mockFullIndexResolution('sha256:frigate-index-new')

      const result = await frigate({ ...KNOWN, digest: 'sha256:old-platform', configDigest: 'sha256:old-config' })

      expect(result).toEqual({ digest: PLATFORM_DIGEST, configDigest: CONFIG_DIGEST, tagDigest: 'sha256:frigate-index-new', fetchFailed: false, errorKind: null })
      expect(manifestRequests()).toEqual(['HEAD stable', 'HEAD stable', 'GET stable', `GET ${PLATFORM_DIGEST}`])
      // Le GET qui suit le HEAD réutilise le jeton déjà obtenu : aucune seconde demande de jeton.
      expect(calls().filter(([url]) => url.startsWith('https://ghcr.io/token'))).toHaveLength(1)
      expect(calls()[3][1].headers.Authorization).toBe('Bearer ghcr-anon-token')
    })

    it('en-tête Docker-Content-Digest absent du HEAD (registre générique) → repli sur le GET complet', async () => {
      mockAuthenticatedHead({ 'Content-Type': 'application/vnd.oci.image.index.v1+json' })
      mockFullIndexResolution(INDEX_DIGEST)

      const result = await frigate(KNOWN)

      expect(result.digest).toBe(PLATFORM_DIGEST)
      expect(manifestRequests()).toEqual(['HEAD stable', 'HEAD stable', 'GET stable', `GET ${PLATFORM_DIGEST}`])
    })

    it('registre public (sonde anonyme 200, GCR/Quay) inchangé → un seul HEAD, rien d\'autre', async () => {
      mockFetch.mockImplementationOnce(() => mockResponse(200, { 'Docker-Content-Digest': 'sha256:quay-manifest' }))

      const result = await callDigest({
        registryHost: 'quay.io', repository: 'prometheus/prometheus', tag: 'latest',
        known: { tagDigest: 'sha256:quay-manifest', digest: 'sha256:quay-manifest', configDigest: 'sha256:quay-config' },
      })

      expect(result).toEqual({ digest: 'sha256:quay-manifest', configDigest: 'sha256:quay-config', tagDigest: 'sha256:quay-manifest', fetchFailed: false, errorKind: null })
      expect(manifestRequests()).toEqual(['HEAD latest'])
    })

    it('image mono-plateforme modifiée sur un registre public → HEAD puis GET anonyme du manifeste', async () => {
      mockFetch
        .mockImplementationOnce(() => mockResponse(200, { 'Docker-Content-Digest': 'sha256:new-manifest' }))
        .mockImplementationOnce(() =>
          mockResponse(200, { 'Content-Type': 'application/vnd.docker.distribution.manifest.v2+json', 'Docker-Content-Digest': 'sha256:new-manifest' }, { config: { digest: 'sha256:new-config' } })
        )

      const result = await callDigest({
        registryHost: 'gcr.io', repository: 'cadvisor/cadvisor', tag: 'latest',
        known: { tagDigest: 'sha256:old-manifest', digest: 'sha256:old-manifest', configDigest: 'sha256:old-config' },
      })

      expect(result).toEqual({ digest: 'sha256:new-manifest', configDigest: 'sha256:new-config', tagDigest: 'sha256:new-manifest', fetchFailed: false, errorKind: null })
      expect(manifestRequests()).toEqual(['HEAD latest', 'GET latest'])
      expect(calls()[1][1].headers.Authorization).toBeUndefined()
    })

    it('HEAD avec le même en-tête Accept que le GET', async () => {
      mockAuthenticatedHead({ 'Docker-Content-Digest': INDEX_DIGEST })

      await frigate(KNOWN)

      const accepts = calls().filter(([url]) => url.includes('/manifests/')).map(([, options]) => options.headers.Accept)
      expect(accepts).toHaveLength(2)
      for (const accept of accepts) expect(accept).toContain(OCI_IMAGE_MANIFEST_MEDIA_TYPE)
    })

    it('429 sur le HEAD (sans corps) → rate-limit, aucun corps lu', async () => {
      const json = vi.fn(() => Promise.reject(new Error('a HEAD response has no body')))
      mockFetch
        .mockImplementationOnce(() => mockResponse(401, { 'WWW-Authenticate': GHCR_CHALLENGE }))
        .mockImplementationOnce(() => mockResponse(200, {}, { token: 'ghcr-anon-token' }))
        .mockImplementationOnce(() => Promise.resolve({ ok: false, status: 429, json, headers: { get: () => null } } as unknown as Response))

      const result = await frigate(KNOWN)

      expect(result).toEqual({ digest: null, configDigest: null, fetchFailed: true, errorKind: 'rate-limit', rateLimit: { retryAfterMs: null, windowMs: null } })
      expect(json).not.toHaveBeenCalled()
      expect(manifestRequests()).toEqual(['HEAD stable', 'HEAD stable'])
    })

    it('404 sur le HEAD → not-found, aucun GET', async () => {
      mockFetch
        .mockImplementationOnce(() => mockResponse(401, { 'WWW-Authenticate': GHCR_CHALLENGE }))
        .mockImplementationOnce(() => mockResponse(200, {}, { token: 'ghcr-anon-token' }))
        .mockImplementationOnce(() => mockResponse(404))

      const result = await frigate(KNOWN)

      expect(result).toEqual({ digest: null, configDigest: null, fetchFailed: false, errorKind: 'not-found' })
      expect(manifestRequests()).toEqual(['HEAD stable', 'HEAD stable'])
    })

    it('aucune empreinte connue → GET complet d\'emblée, comme avant (aucun HEAD)', async () => {
      mockFetch
        .mockImplementationOnce(() => mockResponse(401, { 'WWW-Authenticate': GHCR_CHALLENGE }))
        .mockImplementationOnce(() => mockResponse(200, {}, { token: 'ghcr-anon-token' }))
      mockFullIndexResolution(INDEX_DIGEST)

      const result = await frigate()

      expect(result).toEqual({ digest: PLATFORM_DIGEST, configDigest: CONFIG_DIGEST, tagDigest: INDEX_DIGEST, fetchFailed: false, errorKind: null })
      expect(manifestRequests()).toEqual(['GET stable', 'GET stable', `GET ${PLATFORM_DIGEST}`])
    })
  })

  describe('relais Docker Hub (detectDockerHubRelay, hôtes génériques) - détecté sur le défi, aucun jeton demandé', () => {
    const relay = () => callDigest({ registryHost: 'docker.n8n.io' as never, repository: 'n8nio/n8n', tag: 'latest', detectDockerHubRelay: true })

    it('défi docker.n8n.io réel (auth.docker.io, registry.docker.io, même dépôt) → dockerhub-relay, une seule requête, aucun jeton', async () => {
      mockFetch.mockImplementationOnce(() =>
        mockResponse(401, { 'WWW-Authenticate': 'Bearer realm="https://auth.docker.io/token",service="registry.docker.io",scope="repository:n8nio/n8n:pull"' })
      )

      const result = await relay()

      expect(result).toEqual({ digest: null, configDigest: null, fetchFailed: false, errorKind: 'dockerhub-relay' })
      expect(mockFetch).toHaveBeenCalledTimes(1)
      expect((mockFetch.mock.calls[0][1] as { headers: Record<string, string> }).headers.Authorization).toBeUndefined()
    })

    it.each([
      { trap: 'realm par sous-chaîne', challenge: 'Bearer realm="https://auth.docker.io.evil.example/token",service="registry.docker.io"' },
      { trap: 'autre service', challenge: 'Bearer realm="https://auth.docker.io/token",service="evil.example"' },
      { trap: 'autre dépôt dans le scope', challenge: 'Bearer realm="https://auth.docker.io/token",service="registry.docker.io",scope="repository:victim/private:pull"' },
      { trap: 'service de jeton GHCR (lscr.io)', challenge: 'Bearer realm="https://ghcr.io/token",service="ghcr.io"' },
    ])('$trap → pas un relais Docker Hub, flux générique anonyme', async ({ challenge }) => {
      mockFetch
        .mockImplementationOnce(() => mockResponse(401, { 'WWW-Authenticate': challenge }))
        .mockImplementationOnce(() => mockResponse(200, {}, { token: 'anon-token' }))
        .mockImplementationOnce(() => mockResponse(200, { 'Docker-Content-Digest': 'sha256:relay' }))

      const result = await relay()

      expect(result.errorKind).toBeNull()
      expect(mockFetch).toHaveBeenCalledTimes(3)
    })

    it('détection non demandée (registre de confiance) → défi Docker Hub suivi normalement', async () => {
      mockFetch
        .mockImplementationOnce(() => mockResponse(401, { 'WWW-Authenticate': 'Bearer realm="https://auth.docker.io/token",service="registry.docker.io"' }))
        .mockImplementationOnce(() => mockResponse(200, {}, { token: 'anon-token' }))
        .mockImplementationOnce(() => mockResponse(200, { 'Docker-Content-Digest': 'sha256:hub' }))

      const result = await callDigest({ registryHost: 'registry-1.docker.io', repository: 'n8nio/n8n', tag: 'latest' })

      expect(result.digest).toBe('sha256:hub')
    })
  })

  describe('429 : en-têtes Retry-After et ratelimit-limit remontés avec l\'échec', () => {
    const DOCKER_HUB_CHALLENGE = 'Bearer realm="https://auth.docker.io/token",service="registry.docker.io"'

    function mock429(headers: Record<string, string>) {
      mockFetch
        .mockImplementationOnce(() => mockResponse(401, { 'WWW-Authenticate': DOCKER_HUB_CHALLENGE }))
        .mockImplementationOnce(() => mockResponse(200, {}, { token: 'anon-token' }))
        .mockImplementationOnce(() => mockResponse(429, headers))
    }
    const hub = () => callDigest({ registryHost: 'registry-1.docker.io', repository: 'library/alpine', tag: 'latest' })

    it('Docker Hub, en-tête réel « 100;w=3600 » → fenêtre 1 h, pas de Retry-After', async () => {
      mock429({ 'ratelimit-limit': '100;w=3600', 'ratelimit-remaining': '0;w=3600' })

      expect((await hub()).rateLimit).toEqual({ retryAfterMs: null, windowMs: 3_600_000 })
    })

    it('Retry-After en secondes → retryAfterMs', async () => {
      mock429({ 'Retry-After': '120' })

      expect((await hub()).rateLimit).toEqual({ retryAfterMs: 120_000, windowMs: null })
    })

    it('Retry-After en date HTTP → délai jusqu\'à cette date', async () => {
      mock429({ 'Retry-After': new Date(Date.now() + 30 * 60 * 1000).toUTCString() })

      const retryAfterMs = (await hub()).rateLimit?.retryAfterMs ?? 0
      expect(retryAfterMs).toBeGreaterThan(29 * 60 * 1000)
      expect(retryAfterMs).toBeLessThanOrEqual(30 * 60 * 1000)
    })

    it('en-têtes illisibles → null, jamais une valeur inventée', async () => {
      mock429({ 'Retry-After': 'bientôt', 'ratelimit-limit': '100' })

      expect((await hub()).rateLimit).toEqual({ retryAfterMs: null, windowMs: null })
    })

    it('429 sur la demande de jeton → en-têtes de cette réponse-là', async () => {
      mockFetch
        .mockImplementationOnce(() => mockResponse(401, { 'WWW-Authenticate': DOCKER_HUB_CHALLENGE }))
        .mockImplementationOnce(() => mockResponse(429, { 'Retry-After': '600' }))

      expect((await hub()).rateLimit).toEqual({ retryAfterMs: 600_000, windowMs: null })
    })
  })

  describe('identifiants Docker Hub - envoyés uniquement à https://auth.docker.io/token (service=registry.docker.io), jeton uniquement à registry-1.docker.io', () => {
    const CREDENTIALS = { username: 'myuser', password: 'mytoken' }
    const BASIC = `Basic ${Buffer.from('myuser:mytoken').toString('base64')}`
    const DOCKER_HUB_CHALLENGE = 'Bearer realm="https://auth.docker.io/token",service="registry.docker.io"'

    // Aucune requête, quelle qu'elle soit, ne porte les identifiants.
    function expectCredentialsNeverSent() {
      for (const [, options] of mockFetch.mock.calls as [string, { headers: Record<string, string> }][]) {
        expect(options.headers.Authorization).not.toBe(BASIC)
      }
    }

    function mockAnonymousFlow(challenge: string) {
      mockFetch
        .mockImplementationOnce(() => mockResponse(401, { 'WWW-Authenticate': challenge }))
        .mockImplementationOnce(() => mockResponse(200, {}, { token: 'anon-token' }))
        .mockImplementationOnce(() => mockResponse(200, { 'Docker-Content-Digest': 'sha256:anon' }))
    }

    it('défi Docker Hub exact, hôte registry-1.docker.io → Basic sur la demande de jeton, jeton vers registry-1.docker.io', async () => {
      mockFetch
        .mockImplementationOnce(() => mockResponse(401, { 'WWW-Authenticate': DOCKER_HUB_CHALLENGE }))
        .mockImplementationOnce(() => mockResponse(200, {}, { token: 'authenticated-token' }))
        .mockImplementationOnce(() => mockResponse(200, { 'Docker-Content-Digest': 'sha256:authed' }))

      const result = await callDigest({ registryHost: 'registry-1.docker.io', repository: 'myorg/private', tag: 'latest', tokenCredentials: CREDENTIALS })

      expect(result).toEqual({ digest: 'sha256:authed', configDigest: null, tagDigest: 'sha256:authed', fetchFailed: false, errorKind: null })
      const [tokenUrl, tokenOptions] = mockFetch.mock.calls[1] as [string, { headers: Record<string, string> }]
      expect(new URL(tokenUrl).origin).toBe('https://auth.docker.io')
      expect(tokenOptions.headers.Authorization).toBe(BASIC)
      const [manifestUrl, manifestOptions] = mockFetch.mock.calls[2] as [string, { headers: Record<string, string> }]
      expect(new URL(manifestUrl).host).toBe('registry-1.docker.io')
      expect(manifestOptions.headers.Authorization).toBe('Bearer authenticated-token')
    })

    it('pas d\'identifiants fournis → aucun Authorization sur la demande de jeton (flux anonyme inchangé)', async () => {
      mockAnonymousFlow(DOCKER_HUB_CHALLENGE)

      const result = await callDigest({ registryHost: 'registry-1.docker.io', repository: 'library/alpine', tag: 'latest' })

      expect(result).toEqual({ digest: 'sha256:anon', configDigest: null, tagDigest: 'sha256:anon', fetchFailed: false, errorKind: null })
      const tokenCallHeaders = mockFetch.mock.calls[1][1].headers as Record<string, string>
      expect(tokenCallHeaders.Authorization).toBeUndefined()
    })

    it.each([
      { trap: 'autre hôte', realm: 'https://evil.example/token' },
      { trap: 'suffixe d\'hôte', realm: 'https://auth.docker.io.evil.example/token' },
      { trap: 'sous-chaîne dans le chemin', realm: 'https://evil.example/auth.docker.io/token' },
      { trap: 'http', realm: 'http://auth.docker.io/token' },
      { trap: 'port explicite', realm: 'https://auth.docker.io:8443/token' },
      { trap: 'userinfo', realm: 'https://attacker:x@auth.docker.io/token' },
      { trap: 'autre chemin', realm: 'https://auth.docker.io/collect' },
      { trap: 'paramètres de requête', realm: 'https://auth.docker.io/token?forward=https://evil.example' },
    ])('realm piégé ($trap) → identifiants jamais envoyés, jeton demandé anonymement', async ({ realm }) => {
      mockAnonymousFlow(`Bearer realm="${realm}",service="registry.docker.io"`)

      const result = await callDigest({ registryHost: 'registry-1.docker.io', repository: 'myorg/app', tag: 'latest', tokenCredentials: CREDENTIALS })

      expect(result.errorKind).toBeNull()
      expect(mockFetch).toHaveBeenCalledTimes(3)
      expectCredentialsNeverSent()
    })

    it('service piégé (realm exact, service autre que registry.docker.io) → identifiants jamais envoyés', async () => {
      mockAnonymousFlow('Bearer realm="https://auth.docker.io/token",service="evil.example"')

      await callDigest({ registryHost: 'registry-1.docker.io', repository: 'myorg/app', tag: 'latest', tokenCredentials: CREDENTIALS })

      expectCredentialsNeverSent()
    })

    it('défi Docker Hub exact mais hôte de manifeste autre que registry-1.docker.io → identifiants jamais envoyés (le jeton irait à cet hôte)', async () => {
      mockAnonymousFlow(DOCKER_HUB_CHALLENGE)

      await callDigest({ registryHost: 'ghcr.io', repository: 'myorg/app', tag: 'latest', tokenCredentials: CREDENTIALS })

      expectCredentialsNeverSent()
    })

    it('scope piégé (autre dépôt, push) → scope calculé localement repository:<dépôt>:pull, jamais repris du défi', async () => {
      mockFetch
        .mockImplementationOnce(() =>
          mockResponse(401, { 'WWW-Authenticate': 'Bearer realm="https://auth.docker.io/token",service="registry.docker.io",scope="repository:victim/private:pull,push"' })
        )
        .mockImplementationOnce(() => mockResponse(200, {}, { token: 'authenticated-token' }))
        .mockImplementationOnce(() => mockResponse(200, { 'Docker-Content-Digest': 'sha256:authed' }))

      await callDigest({ registryHost: 'registry-1.docker.io', repository: 'myorg/app', tag: 'latest', tokenCredentials: CREDENTIALS })

      const tokenUrl = new URL(mockFetch.mock.calls[1][0] as string)
      expect(tokenUrl.searchParams.getAll('scope')).toEqual(['repository:myorg/app:pull'])
      expect(tokenUrl.toString()).not.toContain('victim')
    })

    it.each([
      { origin: 'autre origine', location: 'https://evil.example/collect' },
      { origin: 'même origine', location: 'https://auth.docker.io/token-elsewhere' },
    ])('redirection sur la demande de jeton ($origin) → jamais suivie, redirect-refused, aucun identifiant ailleurs', async ({ location }) => {
      mockFetch
        .mockImplementationOnce(() => mockResponse(401, { 'WWW-Authenticate': DOCKER_HUB_CHALLENGE }))
        .mockImplementationOnce(() => mockResponse(302, { Location: location }))

      const result = await callDigest({ registryHost: 'registry-1.docker.io', repository: 'myorg/app', tag: 'latest', tokenCredentials: CREDENTIALS })

      expect(result).toEqual({ digest: null, configDigest: null, fetchFailed: true, errorKind: 'redirect-refused' })
      expect(mockFetch).toHaveBeenCalledTimes(2)
      for (const [url, options] of mockFetch.mock.calls as [string, { redirect?: string }][]) {
        expect(url).not.toBe(location)
        // C'est ce mode qui empêche undici de suivre la redirection en production (le fetch est simulé ici).
        expect(options.redirect).toBe('manual')
      }
    })

    it.each([
      { origin: 'autre origine', location: 'https://evil.example/v2/myorg/app/manifests/latest' },
      { origin: 'même origine', location: 'https://registry-1.docker.io/v2/other/repo/manifests/latest' },
    ])('redirection sur la requête de manifeste avec jeton ($origin) → jamais suivie, redirect-refused', async ({ location }) => {
      mockFetch
        .mockImplementationOnce(() => mockResponse(401, { 'WWW-Authenticate': DOCKER_HUB_CHALLENGE }))
        .mockImplementationOnce(() => mockResponse(200, {}, { token: 'authenticated-token' }))
        .mockImplementationOnce(() => mockResponse(307, { Location: location }))

      const result = await callDigest({ registryHost: 'registry-1.docker.io', repository: 'myorg/app', tag: 'latest', tokenCredentials: CREDENTIALS })

      expect(result).toEqual({ digest: null, configDigest: null, fetchFailed: true, errorKind: 'redirect-refused' })
      expect(mockFetch).toHaveBeenCalledTimes(3)
      for (const [url, options] of mockFetch.mock.calls as [string, { redirect?: string }][]) {
        expect(url).not.toBe(location)
        expect(options.redirect).toBe('manual')
      }
    })

    it('redirection sur la sonde anonyme (registre générique) → jamais suivie, redirect-refused', async () => {
      mockFetch.mockImplementationOnce(() => mockResponse(301, { Location: 'https://evil.example/v2/x/manifests/latest' }))

      const result = await callDigest({ registryHost: 'quay.io', repository: 'myorg/app', tag: 'latest' })

      expect(result).toEqual({ digest: null, configDigest: null, fetchFailed: true, errorKind: 'redirect-refused' })
      expect(mockFetch).toHaveBeenCalledTimes(1)
      expect((mockFetch.mock.calls[0][1] as { redirect?: string }).redirect).toBe('manual')
    })
  })

  describe('garde SSRF sur le host du realm (hostGuard.ts) - indépendante de registryHost', () => {
    it('registryHost légitime (ghcr.io) mais realm renvoyé malveillant (IP privée) → errorKind ssrf-blocked, le token n\'est jamais demandé', async () => {
      mockFetch.mockImplementationOnce(() =>
        mockResponse(401, {
          'WWW-Authenticate': 'Bearer realm="http://internal-metadata.attacker-controlled.test/token",service="ghcr.io"',
        })
      )

      const { lookup } = await import('node:dns/promises')
      ;(lookup as ReturnType<typeof vi.fn>).mockResolvedValueOnce([{ address: '169.254.169.254', family: 4 }])

      const result = await callDigest({
        registryHost: 'ghcr.io',
        repository: 'myorg/myimage',
        tag: 'latest',
      })

      expect(result).toEqual({ digest: null, configDigest: null, fetchFailed: true, errorKind: 'ssrf-blocked' })
      // Un seul appel fetch total (le probe) - jamais un second vers l'URL de token
      // construite à partir du realm malveillant : la preuve directe que le rejet coupe
      // le flux avant fetchToken, pas seulement que le résultat final est correct.
      expect(mockFetch).toHaveBeenCalledTimes(1)
    })

    it('résolution DNS du realm échoue (panne transitoire) → traité comme network-error existant, même log, même fetchFailed', async () => {
      mockFetch.mockImplementationOnce(() =>
        mockResponse(401, { 'WWW-Authenticate': 'Bearer realm="https://ghcr.io/token",service="ghcr.io"' })
      )

      const { lookup } = await import('node:dns/promises')
      ;(lookup as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('ETIMEOUT'))

      const { logger } = await import('../../../logger')
      const result = await callDigest({
        registryHost: 'ghcr.io',
        repository: 'myorg/myimage',
        tag: 'latest',
      })

      expect(result).toEqual({ digest: null, configDigest: null, fetchFailed: true, errorKind: 'network-error' })
      expect(mockFetch).toHaveBeenCalledTimes(1)
      // Chemin catch générique existant pour tout OciClientError non not-found/rate-limit
      // (ociClient.ts) - logger.warn, pas logger.error (réservé aux exceptions brutes non
      // typées OciClientError).
      expect(logger.warn).toHaveBeenCalled()
    })
  })
})
