import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../../services/portainer', () => ({
  getStackFile: vi.fn(),
}))

vi.mock('../../services/registry', () => ({
  CACHE_TTL_MS: 60 * 60 * 1000,
}))

vi.mock('../../logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))

import { getStackFile } from '../../services/portainer'
import { logger } from '../../logger'
import { resolveDanglingImage, resolveEffectiveImageRef } from '../../services/composeResolver'

const mockGetStackFile = getStackFile as ReturnType<typeof vi.fn>
const mockLoggerDebug = logger.debug as ReturnType<typeof vi.fn>
const mockLoggerInfo = logger.info as ReturnType<typeof vi.fn>
const mockLoggerWarn = logger.warn as ReturnType<typeof vi.fn>
const mockLoggerError = logger.error as ReturnType<typeof vi.fn>

const arrStackCompose = `
services:
  sonarr:
    image: lscr.io/linuxserver/sonarr:latest
  radarr:
    image: lscr.io/linuxserver/radarr:latest
  prowlarr:
    image: lscr.io/linuxserver/prowlarr:latest
  bazarr:
    image: lscr.io/linuxserver/bazarr:latest
  qbittorrent:
    image: lscr.io/linuxserver/qbittorrent:latest
`

beforeEach(() => {
  vi.clearAllMocks()
})

describe('resolveDanglingImage', () => {
  it('service trouvé dans le compose → retourne l\'image déclarée', async () => {
    mockGetStackFile.mockResolvedValue('services:\n  app:\n    image: plexinc/pms-docker:latest\n')

    const resolved = await resolveDanglingImage(1, 'app')

    expect(resolved).toBe('plexinc/pms-docker:latest')
  })

  it('stack multi-services (arr-stack) - chaque service résolu indépendamment', async () => {
    mockGetStackFile.mockResolvedValue(arrStackCompose)

    expect(await resolveDanglingImage(2, 'sonarr')).toBe('lscr.io/linuxserver/sonarr:latest')
    expect(await resolveDanglingImage(2, 'radarr')).toBe('lscr.io/linuxserver/radarr:latest')
    expect(await resolveDanglingImage(2, 'qbittorrent')).toBe('lscr.io/linuxserver/qbittorrent:latest')
  })

  it('composeService introuvable dans le YAML parsé → null (fallback unresolved)', async () => {
    mockGetStackFile.mockResolvedValue('services:\n  app:\n    image: nginx:latest\n')

    const resolved = await resolveDanglingImage(101, 'does-not-exist')

    expect(resolved).toBeNull()
  })

  it('parsing YAML qui échoue (fichier malformé) → null, pas de crash', async () => {
    mockGetStackFile.mockResolvedValue('services:\n  app:\n  : : : broken [[[')

    const resolved = await resolveDanglingImage(102, 'app')

    expect(resolved).toBeNull()
  })

  it("échec du fetch Portainer (réseau/5xx) → null, pas d'exception non catchée", async () => {
    mockGetStackFile.mockRejectedValue(new Error('PORTAINER_HTTP_ERROR_500'))

    const resolved = await resolveDanglingImage(103, 'app')

    expect(resolved).toBeNull()
  })

  it('cache mémoire - un second appel identique ne refait pas l\'appel Portainer (TTL non expiré)', async () => {
    mockGetStackFile.mockResolvedValue('services:\n  app:\n    image: nginx:latest\n')

    await resolveDanglingImage(3, 'app')
    await resolveDanglingImage(3, 'app')

    expect(mockGetStackFile).toHaveBeenCalledTimes(1)
  })

  it('résolution réussie → log INFO émis une seule fois, jamais sur un hit de cache derrière', async () => {
    // stackId 201 is unique to this test - the module-level cache Map persists across
    // tests in this file (no reset between them beyond vi.clearAllMocks()), so reusing
    // an id from another test would silently read/pollute its cache entry instead of
    // exercising a real first-resolution.
    mockGetStackFile.mockResolvedValue('services:\n  app:\n    image: plexinc/pms-docker:latest\n')

    await resolveDanglingImage(201, 'app')

    expect(mockLoggerInfo).toHaveBeenCalledTimes(1)
    expect(mockLoggerInfo).toHaveBeenCalledWith(
      { stackId: 201, composeService: 'app', resolvedImage: 'plexinc/pms-docker:latest' },
      'Resolved dangling image via compose file - cache updated'
    )

    // Second call, same key, still within TTL - must hit the cache short-circuit in
    // resolveDanglingImage and never re-enter resolveInner, so no additional log.
    await resolveDanglingImage(201, 'app')

    expect(mockLoggerInfo).toHaveBeenCalledTimes(1)
    expect(mockGetStackFile).toHaveBeenCalledTimes(1)
  })

  it('échec transitoire (fetch) - pas mis en cache, retenté au prochain appel', async () => {
    mockGetStackFile
      .mockRejectedValueOnce(new Error('network error'))
      .mockResolvedValueOnce('services:\n  app:\n    image: nginx:latest\n')

    const first = await resolveDanglingImage(4, 'app')
    const second = await resolveDanglingImage(4, 'app')

    expect(first).toBeNull()
    expect(second).toBe('nginx:latest')
    expect(mockGetStackFile).toHaveBeenCalledTimes(2)
  })

  it('échec structurel (service introuvable) - mis en cache, pas rerésolu même si le fetch réussirait ensuite', async () => {
    mockGetStackFile.mockResolvedValue('services:\n  app:\n    image: nginx:latest\n')

    const first = await resolveDanglingImage(5, 'missing-service')
    const second = await resolveDanglingImage(5, 'missing-service')

    expect(first).toBeNull()
    expect(second).toBeNull()
    expect(mockGetStackFile).toHaveBeenCalledTimes(1)
  })

  it('service sans champ image: → traité comme introuvable, null', async () => {
    mockGetStackFile.mockResolvedValue('services:\n  app:\n    build: .\n')

    const resolved = await resolveDanglingImage(6, 'app')

    expect(resolved).toBeNull()
  })

  it('compose file sans clé services (forme inattendue) → null, pas de crash', async () => {
    mockGetStackFile.mockResolvedValue('networks:\n  default: {}\n')

    const resolved = await resolveDanglingImage(7, 'app')

    expect(resolved).toBeNull()
  })

  it('YAML valide mais racine non-objet (ex: liste) - échoue la validation Zod → null, pas de crash', async () => {
    mockGetStackFile.mockResolvedValue('- one\n- two\n')

    const resolved = await resolveDanglingImage(8, 'app')

    expect(resolved).toBeNull()
  })

  // Limite connue, hors scope de ce fix (voir commentaire en tête de composeResolver.ts) :
  // `image:` est lu tel quel, sans interpolation de variables d'env, sans support
  // extends:/fusion multi-fichiers. Ce test documente le comportement actuel (chaîne
  // littérale non résolue retournée telle quelle) - il ne doit PAS être lu comme un
  // comportement désiré à préserver si l'interpolation est implémentée plus tard.
  it('image: avec interpolation de variable (${TAG}) - retournée littéralement, non résolue (limite connue)', async () => {
    mockGetStackFile.mockResolvedValue('services:\n  app:\n    image: myapp:${TAG}\n')

    const resolved = await resolveDanglingImage(9, 'app')

    expect(resolved).toBe('myapp:${TAG}')
  })

  it('image: "" (chaîne vide) → traitée comme absente, null (pas "résolue" avec une valeur vide)', async () => {
    mockGetStackFile.mockResolvedValue('services:\n  app:\n    image: ""\n')

    const resolved = await resolveDanglingImage(11, 'app')

    expect(resolved).toBeNull()
  })

  it('image: "   " (espaces uniquement) → traitée comme absente, null', async () => {
    mockGetStackFile.mockResolvedValue('services:\n  app:\n    image: "   "\n')

    const resolved = await resolveDanglingImage(12, 'app')

    expect(resolved).toBeNull()
  })

  it('exception imprévue à l\'intérieur de resolveInner (hors branches connues) → ne rejette jamais, retombe sur null + log ERROR', async () => {
    mockGetStackFile.mockResolvedValue('services:\n  app:\n  : : : broken [[[')
    mockLoggerWarn.mockImplementationOnce(() => {
      throw new Error('boom - simulated unforeseen failure inside a known catch branch')
    })

    await expect(resolveDanglingImage(13, 'app')).resolves.toBeNull()
    expect(mockLoggerError).toHaveBeenCalledWith(
      expect.objectContaining({ stackId: 13, composeService: 'app' }),
      expect.stringContaining('Unexpected error')
    )
  })

  it('exception imprévue non-Error (ex: chaîne levée) → ne rejette jamais, log ERROR avec String(err)', async () => {
    mockGetStackFile.mockResolvedValue('services:\n  app:\n  : : : broken [[[')
    // js-yaml/dépendances tierces peuvent lever des valeurs non-Error - vérifie ce cas sans
    // violer la règle @typescript-eslint/only-throw-error sur notre propre code de test.
    mockLoggerWarn.mockImplementationOnce(() => {
      // eslint-disable-next-line @typescript-eslint/only-throw-error
      throw 'boom-non-error'
    })

    await expect(resolveDanglingImage(14, 'app')).resolves.toBeNull()
    expect(mockLoggerError).toHaveBeenCalledWith(
      expect.objectContaining({ stackId: 14, composeService: 'app', err: 'boom-non-error' }),
      expect.stringContaining('Unexpected error')
    )
  })

  it('exception imprévue + deux appels concurrents sur la même clé → les DEUX appelants reçoivent null (le .catch() protège la promesse partagée via inFlight, pas seulement le premier appelant)', async () => {
    let resolveFetch: (value: string) => void
    mockGetStackFile.mockReturnValue(
      new Promise<string>(resolve => { resolveFetch = resolve })
    )
    mockLoggerWarn.mockImplementationOnce(() => {
      throw new Error('boom - simulated unforeseen failure inside a known catch branch')
    })

    const first = resolveDanglingImage(15, 'app')
    const second = resolveDanglingImage(15, 'app')

    resolveFetch!('services:\n  app:\n  : : : broken [[[')

    await expect(Promise.all([first, second])).resolves.toEqual([null, null])
    expect(mockGetStackFile).toHaveBeenCalledTimes(1)
    expect(mockLoggerError).toHaveBeenCalledTimes(1)
  })

  it('résolutions concurrentes sur le même (stackId, composeService) → un seul appel getStackFile (déduplication en vol)', async () => {
    let resolveFetch: (value: string) => void
    mockGetStackFile.mockReturnValue(
      new Promise<string>(resolve => { resolveFetch = resolve })
    )

    const first = resolveDanglingImage(10, 'app')
    const second = resolveDanglingImage(10, 'app')

    resolveFetch!('services:\n  app:\n    image: plexinc/pms-docker:latest\n')

    const [firstResult, secondResult] = await Promise.all([first, second])

    expect(firstResult).toBe('plexinc/pms-docker:latest')
    expect(secondResult).toBe('plexinc/pms-docker:latest')
    expect(mockGetStackFile).toHaveBeenCalledTimes(1)
  })
})

describe('resolveEffectiveImageRef', () => {
  it('image normale (non dangling) → resolutionAttempted/resolved false, image et ref inchangés, pas d\'appel getStackFile', async () => {
    const result = await resolveEffectiveImageRef('nginx:latest', 1, 'web')

    expect(result.image).toBe('nginx:latest')
    expect(result.ref.isUntracked).toBe(false)
    expect(result.resolutionAttempted).toBe(false)
    expect(result.resolved).toBe(false)
    expect(mockGetStackFile).not.toHaveBeenCalled()
  })

  it('digest brut mais portainerStackId null (stack non managée) → resolutionAttempted false, pas d\'appel getStackFile', async () => {
    const rawDigest = 'sha256:' + 'd'.repeat(64)

    const result = await resolveEffectiveImageRef(rawDigest, null, 'plex')

    expect(result.image).toBe(rawDigest)
    expect(result.resolutionAttempted).toBe(false)
    expect(result.resolved).toBe(false)
    expect(mockGetStackFile).not.toHaveBeenCalled()
  })

  it('digest brut mais composeService absent (undefined) → resolutionAttempted false, pas d\'appel getStackFile', async () => {
    const rawDigest = 'sha256:' + 'e'.repeat(64)

    const result = await resolveEffectiveImageRef(rawDigest, 16, undefined)

    expect(result.image).toBe(rawDigest)
    expect(result.resolutionAttempted).toBe(false)
    expect(result.resolved).toBe(false)
    expect(mockGetStackFile).not.toHaveBeenCalled()
  })

  it('digest brut résolu avec succès → resolutionAttempted et resolved true, image/ref recalculés sur l\'image résolue', async () => {
    const rawDigest = 'sha256:' + 'f'.repeat(64)
    mockGetStackFile.mockResolvedValue('services:\n  plex:\n    image: plexinc/pms-docker:latest\n')

    const result = await resolveEffectiveImageRef(rawDigest, 17, 'plex')

    expect(result.image).toBe('plexinc/pms-docker:latest')
    expect(result.ref.repository).toBe('plexinc/pms-docker')
    expect(result.ref.tag).toBe('latest')
    expect(result.resolutionAttempted).toBe(true)
    expect(result.resolved).toBe(true)
  })

  it('digest brut, résolution tentée mais échoue (service introuvable) → resolutionAttempted true, resolved false, image/ref restent le digest brut', async () => {
    const rawDigest = 'sha256:' + '1'.repeat(64)
    mockGetStackFile.mockResolvedValue('services:\n  app:\n    image: nginx:latest\n')

    const result = await resolveEffectiveImageRef(rawDigest, 18, 'plex')

    expect(result.image).toBe(rawDigest)
    expect(result.ref.isUntracked).toBe(true)
    expect(result.resolutionAttempted).toBe(true)
    expect(result.resolved).toBe(false)
  })
})

// Digest pur laissé non surveillé : journalisé ici, au niveau debug seulement. Avant 1.0.2, normalizeImageRef l'écrivait
// en info à chaque analyse, soit à chaque GET /api/stacks (environ une ligne par minute en production, conteneur portal).
describe('resolveEffectiveImageRef : journal d\'un digest pur non résolu', () => {
  const PURE_DIGEST_MESSAGE = 'Image reference is a pure digest with no repository - treating as untracked'

  it('digest pur sans service compose → une ligne debug (no-stack-or-service), aucune en info', async () => {
    const rawDigest = 'sha256:' + '2'.repeat(64)

    await resolveEffectiveImageRef(rawDigest, 19, undefined)

    expect(mockLoggerDebug).toHaveBeenCalledTimes(1)
    expect(mockLoggerDebug).toHaveBeenCalledWith({ image: rawDigest, reason: 'no-stack-or-service' }, PURE_DIGEST_MESSAGE)
    expect(mockLoggerInfo).not.toHaveBeenCalled()
  })

  it('digest pur, résolution par le compose en échec → une ligne debug (unresolved), aucune en info', async () => {
    const rawDigest = 'sha256:' + '3'.repeat(64)
    mockGetStackFile.mockResolvedValue('services:\n  app:\n    image: nginx:latest\n')

    await resolveEffectiveImageRef(rawDigest, 20, 'plex')

    expect(mockLoggerDebug).toHaveBeenCalledWith({ image: rawDigest, reason: 'unresolved' }, PURE_DIGEST_MESSAGE)
    expect(mockLoggerInfo).not.toHaveBeenCalled()
  })

  // Chaque rafraîchissement du tableau de bord rappelle resolveEffectiveImageRef : l'échec structurel est en cache
  // (cache négatif, CACHE_TTL_MS), son warn n'est donc écrit qu'une fois par conteneur tant que le cache vaut.
  it('digest pur, échec structurel répété (deux rafraîchissements) → un seul warn, un seul appel Portainer', async () => {
    const rawDigest = 'sha256:' + '6'.repeat(64)
    mockGetStackFile.mockResolvedValue('services:\n  app:\n    image: nginx:latest\n')

    await resolveEffectiveImageRef(rawDigest, 24, 'portal', 'container-portal')
    await resolveEffectiveImageRef(rawDigest, 24, 'portal', 'container-portal')

    expect(mockGetStackFile).toHaveBeenCalledTimes(1)
    expect(mockLoggerWarn).toHaveBeenCalledTimes(1)
    expect(mockLoggerDebug).toHaveBeenCalledTimes(2)
  })

  it('digest pur résolu par le compose → aucune ligne « pure digest »', async () => {
    const rawDigest = 'sha256:' + '4'.repeat(64)
    mockGetStackFile.mockResolvedValue('services:\n  plex:\n    image: plexinc/pms-docker:latest\n')

    await resolveEffectiveImageRef(rawDigest, 21, 'plex')

    expect(mockLoggerDebug).not.toHaveBeenCalled()
    expect(JSON.stringify(mockLoggerInfo.mock.calls)).not.toContain('pure digest')
  })

  it('image normale, ou depot@sha256 non résolu → aucune ligne « pure digest »', async () => {
    mockGetStackFile.mockResolvedValue('services:\n  app:\n    image: nginx:latest\n')

    await resolveEffectiveImageRef('nginx:latest', 22, 'web')
    await resolveEffectiveImageRef(`myorg/app@sha256:${'5'.repeat(64)}`, 23, 'missing')

    expect(mockLoggerDebug).not.toHaveBeenCalled()
  })
})
