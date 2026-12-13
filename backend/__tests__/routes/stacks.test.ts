import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import request from 'supertest'
import express from 'express'
import type { Request, Response, NextFunction } from 'express'
import type { DiscoveredStack } from '../../services/portainer'
import { createTestServer, type TestServer } from '../helpers/testServer'

// Blocage 'local-build' : couvert de bout en bout par imageClassification.integration.test.ts -
// ici, aucun service local.
vi.mock('../../services/localBuild', () => ({
  findLocalBuildService: vi.fn().mockResolvedValue(null),
}))

vi.mock('../../config/env', () => ({
  env: {
    SHIPKEEPER_STACK_NAME: 'shipkeeper',
    excludedStacks: ['excluded-stack', 'another-excluded'],
  },
}))

vi.mock('../../logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}))

vi.mock('../../middleware/auth', () => ({
  requireAuth: () => (req: Request, _res: Response, next: NextFunction) => {
    req.user = { id: 'u1', username: 'admin', role: 'admin' }
    next()
  },
}))

vi.mock('../../services/portainer', () => ({
  getStacksForEnvironment: vi.fn(),
  getEnvironmentPlatform: vi.fn().mockResolvedValue({ architecture: 'amd64', os: 'linux' }),
}))

// setLocalDigestSourceConfig/setLocalDigestUnavailable no longer imported by routes/stacks.ts
// at all (D2/D4 consolidation - writes moved to scanner.ts) - nothing to mock here anymore.
vi.mock('../../services/registry', () => ({
  getRemoteDigest: vi.fn(),
}))

// Mocked as a black box at the resolveEffectiveImageRef boundary - routes/stacks.ts only
// ever calls that one function, never resolveDanglingImage directly. resolveDanglingImage's
// own behavior (compose parsing, caching, dedup) is unit-tested in composeResolver.test.ts.
vi.mock('../../services/composeResolver', () => ({
  resolveEffectiveImageRef: vi.fn(),
}))

vi.mock('../../services/deployQueue', () => ({
  getActiveDeployStackIds: vi.fn().mockResolvedValue(new Set()),
}))

// vi.hoisted: vi.mock factories run before all other module-level code and can't close
// over ordinary top-level bindings - this is the one shared cache-chain builder used both
// by the db mock below (default: no cached row) and by test bodies further down that need
// a specific cached row (mockSelect.mockReturnValueOnce(makeCacheChain({...}))).
const { makeCacheChain } = vi.hoisted(() => {
  function makeCacheChain(resolvedValue: unknown = null) {
    const chain = {
      select: vi.fn(),
      where: vi.fn(),
      executeTakeFirst: vi.fn().mockResolvedValue(resolvedValue),
    }
    chain.select.mockReturnValue(chain)
    chain.where.mockReturnValue(chain)
    return chain
  }
  return { makeCacheChain }
})

vi.mock('../../db/client', () => {
  return {
    db: {
      // No-arg wrapper - selectFrom(tableName) would otherwise forward its own string
      // argument as makeCacheChain's resolvedValue param, clobbering the default.
      // Default resolvedValue is null (see makeCacheChain above) - routes/stacks.ts treats
      // both null and undefined as "no cache row" (== the real Kysely executeTakeFirst()
      // contract of undefined), so the default here exercises the "never scanned" path.
      selectFrom: vi.fn().mockImplementation(() => makeCacheChain()),
      // No insertInto/updateTable/deleteFrom mocked - routes/stacks.ts performs zero writes
      // on this branch since the D2/D4 consolidation (writes moved to scanner.ts).
    },
    getPreference: vi.fn().mockResolvedValue(null),
  }
})

function makeDiscovered(overrides: Partial<DiscoveredStack> = {}): DiscoveredStack {
  return {
    name: 'myapp',
    environmentId: 1,
    portainerStackId: 1,
    isManaged: true,
    services: [
      { containerName: 'myapp_web_1', image: 'nginx:latest', digest: null, state: 'running' },
    ],
    ...overrides,
  }
}

describe('GET /api/stacks', () => {
  let app: express.Express
  let testServer: TestServer

  afterEach(async () => {
    await testServer.close()
  })

  beforeEach(async () => {
    vi.clearAllMocks()
    const { stacksRouter } = await import('../../routes/stacks')
    const { resolveEffectiveImageRef } = await import('../../services/composeResolver')
    const { normalizeImageRef } = await import('../../services/imageVersion')
    // Default: no dangling-image resolution ever attempted - passthrough to the raw
    // image/ref, exactly like a managed stack with a normal tagged image. Individual
    // tests in the "résolution des images dangling" describe below override this.
    ;(resolveEffectiveImageRef as ReturnType<typeof vi.fn>).mockImplementation((image: string) =>
      Promise.resolve({ image, ref: normalizeImageRef(image), resolutionAttempted: false, resolved: false })
    )
    app = express()
    app.use(express.json())
    app.use('/api', stacksRouter)
    testServer = await createTestServer(app)
  })

  it('retourne 400 si environmentId absent', async () => {
    const res = await request(testServer.server).get('/api/stacks')
    expect(res.status).toBe(400)
  })

  it('retourne 400 si environmentId invalide', async () => {
    const res = await request(testServer.server).get('/api/stacks?environmentId=abc')
    expect(res.status).toBe(400)
  })

  // E022 : avant 2026-11-08 la route renvoyait 200 [] - l'environnement passait pour vide.
  it('liste des conteneurs illisible dans Portainer → 502 STACKS_READ_FAILED (E022), pas une liste vide', async () => {
    const { getStacksForEnvironment } = await import('../../services/portainer')
    const { StacksReadError } = await import('../../lib/stacksReadError')
    vi.mocked(getStacksForEnvironment).mockRejectedValueOnce(new StacksReadError(1, 'fetch failed'))

    const res = await request(testServer.server).get('/api/stacks?environmentId=1')

    expect(res.status).toBe(502)
    expect(res.body).toEqual({ error: 'STACKS_READ_FAILED', code: 'E022' })
  })

  it('retourne 200 avec status up-to-date si digests identiques', async () => {
    const { getStacksForEnvironment } = await import('../../services/portainer')
    const { getRemoteDigest } = await import('../../services/registry')

    const mockGetStacks = getStacksForEnvironment as ReturnType<typeof vi.fn>
    const mockGetRemoteDigest = getRemoteDigest as ReturnType<typeof vi.fn>

    mockGetStacks.mockReturnValue(
      Promise.resolve([makeDiscovered({
        services: [
          { containerName: 'myapp_web_1', image: 'nginx:latest', digest: 'sha256:same', state: 'running' },
        ],
      })])
    )
    mockGetRemoteDigest.mockReturnValue(
      Promise.resolve({ digest: 'sha256:same', checkedAt: new Date().toISOString(), fromCache: false })
    )

    const res = await request(testServer.server).get('/api/stacks?environmentId=1')

    expect(res.status).toBe(200)
    expect(res.body).toHaveLength(1)
    expect(res.body[0].status).toBe('up-to-date')
  })

  it('architecture environnement non détectable → image untracked, pas d\'appel registry (pas de faux positif)', async () => {
    const { getStacksForEnvironment, getEnvironmentPlatform } = await import('../../services/portainer')
    const { getRemoteDigest } = await import('../../services/registry')

    const mockGetStacks = getStacksForEnvironment as ReturnType<typeof vi.fn>
    const mockGetPlatform = getEnvironmentPlatform as ReturnType<typeof vi.fn>
    const mockGetRemoteDigest = getRemoteDigest as ReturnType<typeof vi.fn>

    mockGetPlatform.mockResolvedValueOnce(null)
    mockGetStacks.mockReturnValue(
      Promise.resolve([makeDiscovered({
        services: [
          { containerName: 'myapp_web_1', image: 'nginx:latest', digest: 'sha256:abc', state: 'running' },
        ],
      })])
    )

    const res = await request(testServer.server).get('/api/stacks?environmentId=1')

    expect(res.status).toBe(200)
    expect(res.body[0].status).toBe('untracked')
    expect(res.body[0].images[0].isUntracked).toBe(true)
    expect(res.body[0].images[0].hasUpdate).toBe(false)
    expect(mockGetRemoteDigest).not.toHaveBeenCalled()
  })

  // ASSERTION RÉVISÉE (consolidation D2/D4) : ce service (prom/node-exporter, Docker Hub,
  // origine résolvable) satisfait la garde D4 (service.digest===null, platform connue,
  // origine résolvable) - avant ce chantier, ce cas déclenchait déjà silencieusement
  // setLocalDigestUnavailable côté écriture (mocké, jamais asserté ici), sans que le
  // titre du test ne le documente. Aucune ligne de cache mockée ici (défaut : null,
  // cf. makeCacheChain) → post-refactor, ce cas devient explicitement "jamais scanné"
  // (pending-scan), pas 'untracked' générique.
  it('local_digest null, jamais scanné (aucune ligne cache) → pending-scan, pas de comparaison de digest', async () => {
    const { getStacksForEnvironment } = await import('../../services/portainer')
    const { getRemoteDigest } = await import('../../services/registry')

    const mockGetStacks = getStacksForEnvironment as ReturnType<typeof vi.fn>
    const mockGetRemoteDigest = getRemoteDigest as ReturnType<typeof vi.fn>

    mockGetStacks.mockReturnValue(
      Promise.resolve([makeDiscovered({
        services: [
          { containerName: 'myapp_web_1', image: 'prom/node-exporter:latest', digest: null, state: 'running' },
        ],
      })])
    )

    const res = await request(testServer.server).get('/api/stacks?environmentId=1')

    expect(res.status).toBe(200)
    expect(res.body[0].status).toBe('pending-scan')
    expect(res.body[0].images[0].isUntracked).toBe(true)
    expect(res.body[0].images[0].pendingFirstScan).toBe(true)
    expect(res.body[0].images[0].hasUpdate).toBe(false)
    expect(mockGetRemoteDigest).not.toHaveBeenCalled()
  })

  // ASSERTION RÉVISÉE (consolidation D2/D4) : même situation que le test précédent, avec
  // une origine ghcr.io - même garde D4, même absence de ligne cache mockée.
  it('ghcr.io sans digest local, jamais scanné → pending-scan (indépendamment du registre)', async () => {
    const { getStacksForEnvironment } = await import('../../services/portainer')
    const { getRemoteDigest } = await import('../../services/registry')

    const mockGetStacks = getStacksForEnvironment as ReturnType<typeof vi.fn>
    const mockGetRemoteDigest = getRemoteDigest as ReturnType<typeof vi.fn>

    mockGetStacks.mockReturnValue(
      Promise.resolve([makeDiscovered({
        services: [{ containerName: 'myapp_web_1', image: 'ghcr.io/myorg/myapp:latest', digest: null, state: 'running' }],
      })])
    )

    const res = await request(testServer.server).get('/api/stacks?environmentId=1')

    expect(res.status).toBe(200)
    expect(res.body[0].status).toBe('pending-scan')
    expect(res.body[0].images[0].isUntracked).toBe(true)
    expect(res.body[0].images[0].pendingFirstScan).toBe(true)
    // getRemoteDigest n'est jamais appelé ici - isUntracked reste true, ce qui court-
    // circuite l'appel principal (stacks.ts:172), et la branche D2/D4 ne l'appelle plus
    // du tout depuis la consolidation (déplacé vers scanner.ts).
    expect(mockGetRemoteDigest).not.toHaveBeenCalled()
  })

  // D2/D4 (chantier "digest local via config.digest sur hôtes sans containerd image
  // store", rapport d'investigation host-c du 2026-08-21) : quand service.digest est
  // null (ImageManifestDescriptor absent, ex. overlay2) mais que l'image a une
  // origine résolvable, le repli ImageID local vs remote_config_digest déjà en cache
  // prend le relais. Digests réels capturés lors de l'investigation - pas de fixture
  // inventée.
  describe('repli config.digest (D2/D4) - hôtes sans ImageManifestDescriptor (host-c/overlay2)', () => {
    // SCINDÉ (consolidation D2/D4) : les assertions d'écriture (mockSetConfig) ont migré
    // vers scanner.test.ts - cette lecture pure reste ici, sans mock de
    // setLocalDigestSourceConfig (plus importé du tout par routes/stacks.ts).
    it('ImageID local == remote_config_digest (tensorchord/pgvecto-rs, Docker Hub, fixture réelle confirmée sans mise à jour) → tracked, up-to-date', async () => {
      const { getStacksForEnvironment } = await import('../../services/portainer')
      const { db } = await import('../../db/client')

      const mockGetStacks = getStacksForEnvironment as ReturnType<typeof vi.fn>
      const mockSelect = db.selectFrom as ReturnType<typeof vi.fn>
      // remote_config_digest = config.digest (pas le digest de manifeste) - capturé en
      // direct depuis Docker Hub lors de l'investigation, identique à l'ImageID local
      // (preuve indépendante que cette image host-c n'a pas de mise à jour).
      mockSelect.mockReturnValueOnce(makeCacheChain({
        remote_config_digest: 'sha256:3062a7ddd658eee20fcc428853dd34c23c7ad95fb48e3181922ffef11217389a',
        resolution_status: null,
        local_digest_source: null,
      }))

      mockGetStacks.mockReturnValue(
        Promise.resolve([makeDiscovered({
          services: [{
            containerName: 'immich-postgres',
            image: 'tensorchord/pgvecto-rs:pg14-v0.2.0',
            imageId: 'sha256:3062a7ddd658eee20fcc428853dd34c23c7ad95fb48e3181922ffef11217389a',
            digest: null,
            state: 'running',
          }],
        })])
      )

      const res = await request(testServer.server).get('/api/stacks?environmentId=7')

      expect(res.status).toBe(200)
      expect(res.body[0].images[0].isUntracked).toBe(false)
      expect(res.body[0].images[0].hasUpdate).toBe(false)
      expect(res.body[0].images[0].localDigest).toBe('sha256:3062a7ddd658eee20fcc428853dd34c23c7ad95fb48e3181922ffef11217389a')
      expect(res.body[0].images[0].remoteDigest).toBe('sha256:3062a7ddd658eee20fcc428853dd34c23c7ad95fb48e3181922ffef11217389a')
      expect(res.body[0].status).toBe('up-to-date')
    })

    // MIGRÉ vers scanner.test.ts (consolidation D2/D4) : "local_digest_unavailable périmé
    // → effacé dès que le repli config.digest réussit" (clearsStaleGuard). Pur test de
    // séquencement d'écriture - la race à deux writers qu'il documentait (notes internes
    // 2026-08-21, "état contradictoire en base") devient structurellement impossible une
    // fois lecture ET écriture dans la même fonction (scanner.ts), mais l'invariant reste
    // verrouillé en régression côté scanner.test.ts.

    // MIGRÉ vers scanner.test.ts (consolidation D2/D4) : "resolution_status préexistant
    // différent de local_digest_unavailable → jamais effacé par le repli config.digest".
    // Garde anti-écrasement, désormais interne à scanner.ts.

    // Garde de logique pure - pas d'appel réseau réel nécessaire. Un remote_config_digest
    // déjà en cache peut avoir été résolu pour une autre plateforme qu'un scan antérieur ;
    // si platform est indéterminé maintenant, le comparer à service.imageId reproduirait
    // exactement le risque de faux "update available" que la garde platform === undefined
    // du calcul initial d'isUntracked existe déjà pour prévenir. Le bloc de repli ne doit
    // donc jamais s'exécuter dans ce cas, quel que soit l'état du cache.
    // SCINDÉ (consolidation D2/D4) : la lecture reste ici (le calcul isUntracked est
    // inchangé, toujours dans routes/stacks.ts) ; l'ancienne garde d'écriture
    // (mockSetConfig/mockSetUnavailable jamais appelés) migre vers scanner.test.ts -
    // routes/stacks.ts n'importe plus ces fonctions du tout, rien à asserter ici dessus.
    it('platform indéterminé (architecture environnement non détectable) → le repli config.digest ne s\'exécute pas, même avec un remote_config_digest déjà en cache', async () => {
      const { getStacksForEnvironment, getEnvironmentPlatform } = await import('../../services/portainer')
      const { db } = await import('../../db/client')

      const mockGetStacks = getStacksForEnvironment as ReturnType<typeof vi.fn>
      const mockGetPlatform = getEnvironmentPlatform as ReturnType<typeof vi.fn>
      const mockSelect = db.selectFrom as ReturnType<typeof vi.fn>

      mockGetPlatform.mockResolvedValueOnce(null)
      mockSelect.mockReturnValueOnce(makeCacheChain({
        remote_config_digest: 'sha256:3062a7ddd658eee20fcc428853dd34c23c7ad95fb48e3181922ffef11217389a',
        resolution_status: null,
        local_digest_source: null,
      }))

      mockGetStacks.mockReturnValue(
        Promise.resolve([makeDiscovered({
          services: [{
            containerName: 'immich-postgres',
            image: 'tensorchord/pgvecto-rs:pg14-v0.2.0',
            imageId: 'sha256:3062a7ddd658eee20fcc428853dd34c23c7ad95fb48e3181922ffef11217389a',
            digest: null,
            state: 'running',
          }],
        })])
      )

      const res = await request(testServer.server).get('/api/stacks?environmentId=7')

      expect(res.status).toBe(200)
      expect(res.body[0].images[0].isUntracked).toBe(true)
      expect(res.body[0].images[0].hasUpdate).toBe(false)
      expect(res.body[0].images[0].localDigest).toBeNull()
      expect(res.body[0].images[0].remoteDigest).toBeNull()
      // platform indéterminé → le bloc D2/D4 entier ne s'exécute pas, donc pendingFirstScan
      // reste false même si aucune ligne cache n'était mockée explicitement ici.
      expect(res.body[0].images[0].pendingFirstScan).toBe(false)
    })

    it('ImageID local != remote_config_digest (nginx:alpine, Docker Hub, fixture réelle confirmant une mise à jour réellement disponible) → tracked, update-available', async () => {
      const { getStacksForEnvironment } = await import('../../services/portainer')
      const { db } = await import('../../db/client')

      const mockGetStacks = getStacksForEnvironment as ReturnType<typeof vi.fn>
      const mockSelect = db.selectFrom as ReturnType<typeof vi.fn>
      mockSelect.mockReturnValueOnce(makeCacheChain({
        remote_config_digest: 'sha256:7bc5ba2f958a043e123135f456af857350673b64eaddcf811698239f3a53d6e6',
        resolution_status: null,
        local_digest_source: null,
      }))

      mockGetStacks.mockReturnValue(
        Promise.resolve([makeDiscovered({
          services: [{
            containerName: 'movie-cleaner-nginx',
            image: 'nginx:alpine',
            imageId: 'sha256:f0ba77f796e57c6fa89ae7f4fdad1665d6fcbd8e3f211535120542b337f9959e',
            digest: null,
            state: 'running',
          }],
        })])
      )

      const res = await request(testServer.server).get('/api/stacks?environmentId=7')

      expect(res.status).toBe(200)
      expect(res.body[0].images[0].isUntracked).toBe(false)
      expect(res.body[0].images[0].hasUpdate).toBe(true)
      expect(res.body[0].status).toBe('update-available')
    })

    // REDÉCOUPÉ, pas un simple déplacement (consolidation D2/D4) : ce test modélisait une
    // ligne de cache absente (makeCacheChain(null)) et attendait du chemin de LECTURE
    // lui-même qu'il écrive le marqueur local_digest_unavailable. Post-refactor, une ligne
    // absente est exactement le cas "jamais scanné" (pending-scan), plus
    // local_digest_unavailable (qui suppose désormais que scanner.ts a authentiquement
    // tenté et échoué). Ce test devient donc une lecture pure sans écriture - le pendant
    // "scanner.ts écrit resolution_status='local_digest_unavailable' quand
    // fetchFailed:false && digest:null" est un test scanner.test.ts distinct et isolé,
    // pas une simple relocalisation de celui-ci.
    it('ni ImageManifestDescriptor ni ligne cache (jamais scanné) → pending-scan, zéro écriture déclenchée', async () => {
      const { getStacksForEnvironment } = await import('../../services/portainer')
      const { getRemoteDigest } = await import('../../services/registry')
      const { db } = await import('../../db/client')

      const mockGetStacks = getStacksForEnvironment as ReturnType<typeof vi.fn>
      const mockGetRemoteDigest = getRemoteDigest as ReturnType<typeof vi.fn>
      const mockSelect = db.selectFrom as ReturnType<typeof vi.fn>
      mockSelect.mockReturnValueOnce(makeCacheChain(null))

      mockGetStacks.mockReturnValue(
        Promise.resolve([makeDiscovered({
          services: [{
            containerName: 'readur-postgres',
            image: 'postgres:17',
            imageId: 'sha256:2d6ecff94c7417f93799039c2884c5d86515ec6e8289b1141ce6773de40f538d',
            digest: null,
            state: 'running',
          }],
        })])
      )

      const res = await request(testServer.server).get('/api/stacks?environmentId=7')

      expect(res.status).toBe(200)
      expect(res.body[0].images[0].isUntracked).toBe(true)
      expect(res.body[0].images[0].pendingFirstScan).toBe(true)
      expect(res.body[0].status).toBe('pending-scan')
      // setLocalDigestUnavailable n'existe plus dans le périmètre de routes/stacks.ts -
      // seule garantie vérifiable ici : aucun appel réseau non plus (chemin lecture pure).
      expect(mockGetRemoteDigest).not.toHaveBeenCalled()
    })

    it("resolution_status='local_digest_unavailable' déjà en cache (2ᵉ passage), toujours pas de remote_config_digest → localDigestUnresolved:true, status 'local-unresolved' (pas 'untracked'), aucune ré-écriture", async () => {
      const { getStacksForEnvironment } = await import('../../services/portainer')
      const { getRemoteDigest } = await import('../../services/registry')
      const { db } = await import('../../db/client')

      const mockGetStacks = getStacksForEnvironment as ReturnType<typeof vi.fn>
      const mockGetRemoteDigest = getRemoteDigest as ReturnType<typeof vi.fn>
      const mockSelect = db.selectFrom as ReturnType<typeof vi.fn>
      mockSelect.mockReturnValueOnce(makeCacheChain({
        remote_config_digest: null,
        resolution_status: 'local_digest_unavailable',
        local_digest_source: null,
      }))

      mockGetStacks.mockReturnValue(
        Promise.resolve([makeDiscovered({
          services: [{
            containerName: 'readur-postgres',
            image: 'postgres:17',
            imageId: 'sha256:2d6ecff94c7417f93799039c2884c5d86515ec6e8289b1141ce6773de40f538d',
            digest: null,
            state: 'running',
          }],
        })])
      )

      const res = await request(testServer.server).get('/api/stacks?environmentId=7')

      expect(res.status).toBe(200)
      expect(res.body[0].images[0].localDigestUnresolved).toBe(true)
      expect(res.body[0].images[0].pendingFirstScan).toBe(false)
      expect(res.body[0].status).toBe('local-unresolved')
      // Aucune écriture ni aucun appel réseau - lecture pure (setLocalDigestUnavailable
      // n'est plus importé du tout par routes/stacks.ts).
      expect(mockGetRemoteDigest).not.toHaveBeenCalled()
    })

    it("resolution_status='local_digest_unavailable' déjà en cache MAIS aussi cacheStale → status 'local-unresolved' prime sur 'anchor-check' (priorité de cascade)", async () => {
      const { getStacksForEnvironment } = await import('../../services/portainer')
      const { db } = await import('../../db/client')

      const mockGetStacks = getStacksForEnvironment as ReturnType<typeof vi.fn>
      const mockSelect = db.selectFrom as ReturnType<typeof vi.fn>
      mockSelect.mockReturnValueOnce(makeCacheChain({
        remote_config_digest: null,
        resolution_status: 'local_digest_unavailable',
        local_digest_source: null,
        cache_stale: 1,
      }))

      mockGetStacks.mockReturnValue(
        Promise.resolve([makeDiscovered({
          services: [{
            containerName: 'readur-postgres',
            image: 'postgres:17',
            imageId: 'sha256:2d6ecff94c7417f93799039c2884c5d86515ec6e8289b1141ce6773de40f538d',
            digest: null,
            state: 'running',
          }],
        })])
      )

      const res = await request(testServer.server).get('/api/stacks?environmentId=7')

      expect(res.status).toBe(200)
      expect(res.body[0].status).toBe('local-unresolved')
    })

    // Garde d'écriture caduque supprimée (pas migrée) : routes/stacks.ts n'importe plus
    // setLocalDigestSourceConfig/setLocalDigestUnavailable du tout post-refactor - asserter
    // leur non-appel n'aurait plus de sens (rien à mocker). La lecture reste inchangée.
    it('ImageManifestDescriptor présent (host-b, postgres:16-alpine, fixture réelle) → chemin historique inchangé (D2, zéro régression)', async () => {
      const { getStacksForEnvironment } = await import('../../services/portainer')
      const { getRemoteDigest } = await import('../../services/registry')

      const mockGetStacks = getStacksForEnvironment as ReturnType<typeof vi.fn>
      const mockGetRemoteDigest = getRemoteDigest as ReturnType<typeof vi.fn>
      mockGetRemoteDigest.mockReturnValue(
        Promise.resolve({
          digest: 'sha256:7a396fd264a2067788b6551122b50f162bf6136312c7fc9d74381cb92c648382',
          configDigest: 'sha256:7a396fd264a2067788b6551122b50f162bf6136312c7fc9d74381cb92c648382',
          checkedAt: new Date().toISOString(),
          fromCache: false,
          fetchFailed: false,
        })
      )

      mockGetStacks.mockReturnValue(
        Promise.resolve([makeDiscovered({
          services: [{
            containerName: 'sure-db',
            image: 'postgres:16-alpine',
            imageId: 'sha256:57c72fd2a128e416c7fcc499958864df5301e940bca0a56f58fddf30ffc07777',
            // ImageManifestDescriptor présent (host-b, containerd image store) -
            // digest réel capturé lors de l'investigation.
            digest: 'sha256:7a396fd264a2067788b6551122b50f162bf6136312c7fc9d74381cb92c648382',
            state: 'running',
          }],
        })])
      )

      const res = await request(testServer.server).get('/api/stacks?environmentId=6')

      expect(res.status).toBe(200)
      expect(res.body[0].images[0].isUntracked).toBe(false)
      expect(res.body[0].images[0].hasUpdate).toBe(false)
      expect(res.body[0].status).toBe('up-to-date')

      expect(res.body[0].images[0].pendingFirstScan).toBe(false)
    })
  })

  describe('résolution OCI (ghcr/gcr/quay) - gate isUntracked élargi', () => {
    it('image ghcr.io avec digest local présent → tracked (isUntracked:false), getRemoteDigest appelé', async () => {
      const { getStacksForEnvironment } = await import('../../services/portainer')
      const { getRemoteDigest } = await import('../../services/registry')

      const mockGetStacks = getStacksForEnvironment as ReturnType<typeof vi.fn>
      const mockGetRemoteDigest = getRemoteDigest as ReturnType<typeof vi.fn>

      mockGetStacks.mockReturnValue(
        Promise.resolve([makeDiscovered({
          services: [{ containerName: 'myapp_web_1', image: 'ghcr.io/myorg/myapp:latest', digest: 'sha256:local', state: 'running' }],
        })])
      )
      mockGetRemoteDigest.mockReturnValue(
        Promise.resolve({ digest: 'sha256:local', checkedAt: new Date().toISOString(), fromCache: false, fetchFailed: false })
      )

      const res = await request(testServer.server).get('/api/stacks?environmentId=1')

      expect(res.status).toBe(200)
      expect(res.body[0].images[0].isUntracked).toBe(false)
      expect(res.body[0].status).toBe('up-to-date')
      expect(mockGetRemoteDigest).toHaveBeenCalledWith(
        expect.objectContaining({ image: 'ghcr.io/myorg/myapp:latest' })
      )
    })

    it.each(['ghcr.io/myorg/myapp:latest', 'gcr.io/myorg/myapp:latest', 'quay.io/myorg/myapp:latest'])(
      '%s avec fetchFailed:true (auth-failed/malformed-challenge → registry_error) → hasError:true, badge "Erreur" surfacé',
      async image => {
        const { getStacksForEnvironment } = await import('../../services/portainer')
        const { getRemoteDigest } = await import('../../services/registry')

        const mockGetStacks = getStacksForEnvironment as ReturnType<typeof vi.fn>
        const mockGetRemoteDigest = getRemoteDigest as ReturnType<typeof vi.fn>

        mockGetStacks.mockReturnValue(
          Promise.resolve([makeDiscovered({
            services: [{ containerName: 'myapp_web_1', image, digest: 'sha256:local', state: 'running' }],
          })])
        )
        mockGetRemoteDigest.mockReturnValue(
          Promise.resolve({ digest: null, checkedAt: new Date().toISOString(), fromCache: false, fetchFailed: true })
        )

        const res = await request(testServer.server).get('/api/stacks?environmentId=1')

        expect(res.status).toBe(200)
        expect(res.body[0].images[0].hasError).toBe(true)
        expect(res.body[0].status).toBe('error')
      }
    )
  })

  it('isManaged: false - status untracked et images extraites depuis services', async () => {
    const { getStacksForEnvironment } = await import('../../services/portainer')

    const mockGetStacks = getStacksForEnvironment as ReturnType<typeof vi.fn>

    mockGetStacks.mockReturnValue(
      Promise.resolve([makeDiscovered({
        isManaged: false,
        portainerStackId: null,
        services: [
          { containerName: 'myapp_web_1', image: 'nginx:1.25', digest: 'sha256:abc', state: 'running' },
          { containerName: 'myapp_db_1', image: 'postgres:16', digest: null, state: 'running' },
        ],
      })])
    )

    const res = await request(testServer.server).get('/api/stacks?environmentId=1')

    expect(res.status).toBe(200)
    expect(res.body[0].status).toBe('untracked')
    expect(res.body[0].isManaged).toBe(false)
    expect(res.body[0].id).toBeNull()
    expect(res.body[0].images).toHaveLength(2)
    expect(res.body[0].images[0]).toMatchObject({
      name: 'nginx:1.25',
      cacheKey: 'library/nginx:1.25',
      localDigest: 'sha256:abc',
      remoteDigest: null,
      hasUpdate: false,
      isUntracked: true,
      untrackedReason: 'unmanaged',
    })
    expect(res.body[0].images[1]).toMatchObject({
      name: 'postgres:16',
      cacheKey: 'library/postgres:16',
      localDigest: null,
      remoteDigest: null,
      hasUpdate: false,
      isUntracked: true,
    })
  })

  // ASSERTION AJOUTÉE (consolidation D2/D4) : le second service (ghcr.io/exporter,
  // digest local null, origine résolvable, aucune ligne cache mockée) satisfait la garde
  // D4 - avant ce chantier il déclenchait déjà silencieusement setLocalDigestUnavailable
  // côté écriture (mocké, jamais asserté). Le statut AGRÉGÉ du test reste 'up-to-date'
  // (nginx gagne la cascade, pending-scan est sous up-to-date) - seule l'assertion par
  // image sur ce second service est nouvelle, pour documenter explicitement le
  // changement plutôt que le laisser implicite.
  it('stack mixte (1 image à jour + 1 en attente de premier scan) → status up-to-date (priorité)', async () => {
    const { getStacksForEnvironment } = await import('../../services/portainer')
    const { getRemoteDigest } = await import('../../services/registry')

    const mockGetStacks = getStacksForEnvironment as ReturnType<typeof vi.fn>
    const mockGetRemoteDigest = getRemoteDigest as ReturnType<typeof vi.fn>

    mockGetStacks.mockReturnValue(
      Promise.resolve([makeDiscovered({
        services: [
          { containerName: 'myapp_web_1', image: 'nginx:latest', digest: 'sha256:same', state: 'running' },
          { containerName: 'myapp_exporter_1', image: 'ghcr.io/myorg/exporter:latest', digest: null, state: 'running' },
        ],
      })])
    )
    mockGetRemoteDigest.mockImplementation(({ image }: { image: string }) =>
      Promise.resolve({
        digest: image.includes('ghcr.io') ? null : 'sha256:same',
        checkedAt: new Date().toISOString(),
        fromCache: false,
      })
    )

    const res = await request(testServer.server).get('/api/stacks?environmentId=1')

    expect(res.status).toBe(200)
    expect(res.body[0].images).toHaveLength(2)
    expect(res.body[0].status).toBe('up-to-date')
    expect(res.body[0].images[1].pendingFirstScan).toBe(true)
  })

  // ASSERTION RÉVISÉE (consolidation D2/D4) : les deux services (ghcr.io, quay.io,
  // digest local null, aucune ligne cache mockée) satisfont la garde D4 → status agrégé
  // 'pending-scan', plus 'untracked' générique (même changement qu'aux tests L168/L192).
  it('stack avec uniquement des images en attente de premier scan → status pending-scan', async () => {
    const { getStacksForEnvironment } = await import('../../services/portainer')

    const mockGetStacks = getStacksForEnvironment as ReturnType<typeof vi.fn>

    mockGetStacks.mockReturnValue(
      Promise.resolve([makeDiscovered({
        services: [
          { containerName: 'myapp_a_1', image: 'ghcr.io/myorg/a:latest', digest: null, state: 'running' },
          { containerName: 'myapp_b_1', image: 'quay.io/myorg/b:latest', digest: null, state: 'running' },
        ],
      })])
    )

    const res = await request(testServer.server).get('/api/stacks?environmentId=1')

    expect(res.status).toBe(200)
    expect(res.body[0].status).toBe('pending-scan')
    expect(res.body[0].images[0].pendingFirstScan).toBe(true)
    expect(res.body[0].images[1].pendingFirstScan).toBe(true)
  })

  it('isManaged: true préserve le status calculé normalement', async () => {
    const { getStacksForEnvironment } = await import('../../services/portainer')
    const { getRemoteDigest } = await import('../../services/registry')

    const mockGetStacks = getStacksForEnvironment as ReturnType<typeof vi.fn>
    const mockGetRemoteDigest = getRemoteDigest as ReturnType<typeof vi.fn>

    mockGetStacks.mockReturnValue(
      Promise.resolve([makeDiscovered({
        services: [
          { containerName: 'myapp_web_1', image: 'nginx:latest', digest: 'sha256:local', state: 'running' },
        ],
      })])
    )
    mockGetRemoteDigest.mockReturnValue(
      Promise.resolve({ digest: 'sha256:remote', checkedAt: new Date().toISOString(), fromCache: false })
    )

    const res = await request(testServer.server).get('/api/stacks?environmentId=1')

    expect(res.status).toBe(200)
    expect(res.body[0].isManaged).toBe(true)
    expect(['up-to-date', 'update-available']).toContain(res.body[0].status)
  })

  // ASSERTION AJOUTÉE (consolidation D2/D4) : makeDiscovered() par défaut a un service
  // digest:null (nginx:latest, résolvable), sans ligne cache mockée → les deux stacks
  // satisfont la garde D4 et deviennent 'pending-scan' (avant ce chantier, silencieusement
  // setLocalDigestUnavailable côté écriture, mocké, jamais asserté). Non pertinent pour
  // l'objet du test (isShipKeeper) mais vérifié explicitement pour ne pas laisser un
  // changement de statut implicite et non couvert.
  it('marque isShipKeeper correctement', async () => {
    const { getStacksForEnvironment } = await import('../../services/portainer')
    const { getRemoteDigest } = await import('../../services/registry')
    const { db } = await import('../../db/client')

    const mockGetStacks = getStacksForEnvironment as ReturnType<typeof vi.fn>
    const mockGetRemoteDigest = getRemoteDigest as ReturnType<typeof vi.fn>
    // Isolation explicite du cache - voir le commentaire équivalent dans le test
    // "isExcluded" plus bas (même fichier) pour la raison précise.
    ;(db.selectFrom as ReturnType<typeof vi.fn>).mockReturnValue(makeCacheChain())

    mockGetStacks.mockReturnValue(
      Promise.resolve([
        makeDiscovered({ name: 'shipkeeper', portainerStackId: 1 }),
        makeDiscovered({ name: 'myapp', portainerStackId: 2 }),
      ])
    )
    mockGetRemoteDigest.mockReturnValue(
      Promise.resolve({ digest: null, checkedAt: new Date().toISOString(), fromCache: false })
    )

    const res = await request(testServer.server).get('/api/stacks?environmentId=1')

    expect(res.status).toBe(200)
    const sk = res.body.find((s: { name: string }) => s.name === 'shipkeeper')
    const other = res.body.find((s: { name: string }) => s.name === 'myapp')
    expect(sk.isShipKeeper).toBe(true)
    expect(other.isShipKeeper).toBe(false)
    expect(sk.status).toBe('pending-scan')
  })

  it('cache_stale sur une image → status anchor-check (priorité sur up-to-date/update-available)', async () => {
    const { getStacksForEnvironment } = await import('../../services/portainer')
    const { getRemoteDigest } = await import('../../services/registry')
    const { db } = await import('../../db/client')

    const mockGetStacks = getStacksForEnvironment as ReturnType<typeof vi.fn>
    const mockGetRemoteDigest = getRemoteDigest as ReturnType<typeof vi.fn>
    const mockSelectFrom = db.selectFrom as ReturnType<typeof vi.fn>

    mockGetStacks.mockReturnValue(
      Promise.resolve([makeDiscovered({
        services: [
          { containerName: 'myapp_web_1', image: 'nginx:latest', digest: 'sha256:same', state: 'running' },
        ],
      })])
    )
    mockGetRemoteDigest.mockReturnValue(
      Promise.resolve({ digest: 'sha256:same', checkedAt: new Date().toISOString(), fromCache: false })
    )
    mockSelectFrom.mockImplementation(() => {
      const chain = {
        select: vi.fn(),
        where: vi.fn(),
        executeTakeFirst: vi.fn().mockResolvedValue({ llm_summary: null, rate_limited_until: null, cache_stale: 1 }),
      }
      chain.select.mockReturnValue(chain)
      chain.where.mockReturnValue(chain)
      return chain
    })

    const res = await request(testServer.server).get('/api/stacks?environmentId=1')

    expect(res.status).toBe(200)
    expect(res.body[0].images[0].cacheStale).toBe(true)
    expect(res.body[0].status).toBe('anchor-check')
  })

  it('un service en erreur (registry) + un en cache_stale → status error (priorité la plus haute)', async () => {
    const { getStacksForEnvironment } = await import('../../services/portainer')
    const { getRemoteDigest } = await import('../../services/registry')
    const { db } = await import('../../db/client')

    const mockGetStacks = getStacksForEnvironment as ReturnType<typeof vi.fn>
    const mockGetRemoteDigest = getRemoteDigest as ReturnType<typeof vi.fn>
    const mockSelectFrom = db.selectFrom as ReturnType<typeof vi.fn>

    const cacheByKey: Record<string, { llm_summary: null; rate_limited_until: null; cache_stale: number; stale_retry_count: number }> = {
      'library/nginx:latest': { llm_summary: null, rate_limited_until: null, cache_stale: 0, stale_retry_count: 0 },
      'library/redis:7-alpine': { llm_summary: null, rate_limited_until: null, cache_stale: 1, stale_retry_count: 1 },
    }

    mockGetStacks.mockReturnValue(
      Promise.resolve([makeDiscovered({
        services: [
          { containerName: 'myapp_web_1', image: 'nginx:latest', digest: 'sha256:same', state: 'running' },
          { containerName: 'myapp_cache_1', image: 'redis:7-alpine', digest: 'sha256:redis-same', state: 'running' },
        ],
      })])
    )
    mockGetRemoteDigest.mockImplementation(({ image }: { image: string }) => {
      if (image.includes('nginx')) {
        return Promise.resolve({ digest: null, checkedAt: new Date().toISOString(), fromCache: false, fetchFailed: true })
      }
      return Promise.resolve({ digest: 'sha256:redis-same', checkedAt: new Date().toISOString(), fromCache: false, fetchFailed: false })
    })
    mockSelectFrom.mockImplementation(() => {
      let lastKey: string | undefined
      const chain = {
        select: vi.fn(),
        where: vi.fn((col: string, _op: string, val: string) => {
          if (col === 'image_name') lastKey = val
          return chain
        }),
        executeTakeFirst: vi.fn(() => Promise.resolve(cacheByKey[lastKey ?? ''] ?? null)),
      }
      chain.select.mockReturnValue(chain)
      return chain
    })

    const res = await request(testServer.server).get('/api/stacks?environmentId=1')

    expect(res.status).toBe(200)
    expect(res.body[0].images).toHaveLength(2)
    expect(res.body[0].images.find((i: { name: string }) => i.name === 'nginx:latest').hasError).toBe(true)
    expect(res.body[0].images.find((i: { name: string }) => i.name === 'redis:7-alpine').cacheStale).toBe(true)
    expect(res.body[0].status).toBe('error')
  })

  it('un service anchor-lost (stale_retry_count >= max) + un anchor-check → status anchor-lost (priorité au-dessus)', async () => {
    const { getStacksForEnvironment } = await import('../../services/portainer')
    const { getRemoteDigest } = await import('../../services/registry')
    const { db } = await import('../../db/client')

    const mockGetStacks = getStacksForEnvironment as ReturnType<typeof vi.fn>
    const mockGetRemoteDigest = getRemoteDigest as ReturnType<typeof vi.fn>
    const mockSelectFrom = db.selectFrom as ReturnType<typeof vi.fn>

    const cacheByKey: Record<string, { llm_summary: null; rate_limited_until: null; cache_stale: number; stale_retry_count: number }> = {
      'library/nginx:latest': { llm_summary: null, rate_limited_until: null, cache_stale: 1, stale_retry_count: 1 },
      'library/redis:7-alpine': { llm_summary: null, rate_limited_until: null, cache_stale: 1, stale_retry_count: 12 },
    }

    mockGetStacks.mockReturnValue(
      Promise.resolve([makeDiscovered({
        services: [
          { containerName: 'myapp_web_1', image: 'nginx:latest', digest: 'sha256:same', state: 'running' },
          { containerName: 'myapp_cache_1', image: 'redis:7-alpine', digest: 'sha256:redis-same', state: 'running' },
        ],
      })])
    )
    mockGetRemoteDigest.mockReturnValue(
      Promise.resolve({ digest: 'sha256:same', checkedAt: new Date().toISOString(), fromCache: false, fetchFailed: false })
    )
    mockSelectFrom.mockImplementation(() => {
      let lastKey: string | undefined
      const chain = {
        select: vi.fn(),
        where: vi.fn((col: string, _op: string, val: string) => {
          if (col === 'image_name') lastKey = val
          return chain
        }),
        executeTakeFirst: vi.fn(() => Promise.resolve(cacheByKey[lastKey ?? ''] ?? null)),
      }
      chain.select.mockReturnValue(chain)
      return chain
    })

    const res = await request(testServer.server).get('/api/stacks?environmentId=1')

    expect(res.status).toBe(200)
    expect(res.body[0].images.find((i: { name: string }) => i.name === 'nginx:latest').staleRetryExhausted).toBe(false)
    expect(res.body[0].images.find((i: { name: string }) => i.name === 'redis:7-alpine').staleRetryExhausted).toBe(true)
    expect(res.body[0].status).toBe('anchor-lost')
  })

  // ASSERTION AJOUTÉE (consolidation D2/D4) : même situation que le test isShipKeeper
  // ci-dessus (fixture par défaut, garde D4 satisfaite, aucune ligne cache mockée).
  it('marque isExcluded correctement', async () => {
    const { getStacksForEnvironment } = await import('../../services/portainer')
    const { getRemoteDigest } = await import('../../services/registry')
    const { db } = await import('../../db/client')

    const mockGetStacks = getStacksForEnvironment as ReturnType<typeof vi.fn>
    const mockGetRemoteDigest = getRemoteDigest as ReturnType<typeof vi.fn>
    // Isolation explicite : un test précédent (anchor-lost) laisse db.selectFrom sur un
    // .mockImplementation() personnalisé - vi.clearAllMocks() (beforeEach) ne réinitialise
    // que l'historique d'appels, jamais une implémentation posée par .mockImplementation()/
    // .mockReturnValue(). Sans cette ligne, ce test hérite silencieusement du cache mocké
    // par le test précédent (pré-existant, invisible avant l'ajout de l'assertion status
    // ci-dessous, qui elle en dépend).
    ;(db.selectFrom as ReturnType<typeof vi.fn>).mockReturnValue(makeCacheChain())

    mockGetStacks.mockReturnValue(
      Promise.resolve([
        makeDiscovered({ name: 'excluded-stack', portainerStackId: 1 }),
        makeDiscovered({ name: 'normal-stack', portainerStackId: 2 }),
      ])
    )
    mockGetRemoteDigest.mockReturnValue(
      Promise.resolve({ digest: null, checkedAt: new Date().toISOString(), fromCache: false })
    )

    const res = await request(testServer.server).get('/api/stacks?environmentId=1')

    expect(res.status).toBe(200)
    const excluded = res.body.find((s: { name: string }) => s.name === 'excluded-stack')
    const normal = res.body.find((s: { name: string }) => s.name === 'normal-stack')
    expect(excluded.isExcluded).toBe(true)
    expect(normal.isExcluded).toBe(false)
    expect(excluded.status).toBe('pending-scan')
  })

  describe('résolution des images dangling (digest brut)', () => {
    const rawDigest = 'sha256:' + 'a'.repeat(64)

    it('digest brut + service résolu via compose → cacheKey et name utilisent l\'image résolue', async () => {
      const { getStacksForEnvironment } = await import('../../services/portainer')
      const { getRemoteDigest } = await import('../../services/registry')
      const { resolveEffectiveImageRef } = await import('../../services/composeResolver')
      const { normalizeImageRef } = await import('../../services/imageVersion')

      const mockGetStacks = getStacksForEnvironment as ReturnType<typeof vi.fn>
      const mockGetRemoteDigest = getRemoteDigest as ReturnType<typeof vi.fn>
      const mockResolve = resolveEffectiveImageRef as ReturnType<typeof vi.fn>

      mockGetStacks.mockReturnValue(
        Promise.resolve([makeDiscovered({
          portainerStackId: 10,
          services: [
            { containerName: 'myapp_plex_1', image: rawDigest, digest: rawDigest, state: 'running', composeService: 'plex' },
          ],
        })])
      )
      mockResolve.mockResolvedValue({
        image: 'plexinc/pms-docker:latest',
        ref: normalizeImageRef('plexinc/pms-docker:latest'),
        resolutionAttempted: true,
        resolved: true,
      })
      mockGetRemoteDigest.mockResolvedValue(
        { digest: 'sha256:remote', checkedAt: new Date().toISOString(), fromCache: false, fetchFailed: false }
      )

      const res = await request(testServer.server).get('/api/stacks?environmentId=1')

      expect(res.status).toBe(200)
      expect(mockResolve).toHaveBeenCalledWith(rawDigest, 10, 'plex', undefined) // fixture sans Id de conteneur
      expect(res.body[0].images[0].name).toBe('plexinc/pms-docker:latest')
      expect(res.body[0].images[0].cacheKey).toBe('plexinc/pms-docker:latest')
      expect(res.body[0].images[0].isUntracked).toBe(false)
      expect(mockGetRemoteDigest).toHaveBeenCalledWith(
        expect.objectContaining({ image: 'plexinc/pms-docker:latest' })
      )
    })

    it('digest brut + composeService absent → reste untracked sans tenter de résolution', async () => {
      const { getStacksForEnvironment } = await import('../../services/portainer')
      const { resolveEffectiveImageRef } = await import('../../services/composeResolver')

      const mockGetStacks = getStacksForEnvironment as ReturnType<typeof vi.fn>
      const mockResolve = resolveEffectiveImageRef as ReturnType<typeof vi.fn>

      mockGetStacks.mockReturnValue(
        Promise.resolve([makeDiscovered({
          portainerStackId: 10,
          services: [
            { containerName: 'myapp_plex_1', image: rawDigest, digest: rawDigest, state: 'running' },
          ],
        })])
      )

      const res = await request(testServer.server).get('/api/stacks?environmentId=1')

      expect(res.status).toBe(200)
      expect(mockResolve).toHaveBeenCalledWith(rawDigest, 10, undefined, undefined) // fixture sans Id de conteneur
      expect(res.body[0].images[0].isUntracked).toBe(true)
      expect(res.body[0].images[0].name).toBe(rawDigest)
    })

    it('digest brut + résolution échoue (service introuvable / YAML invalide) → fallback untracked, pas de crash', async () => {
      const { getStacksForEnvironment } = await import('../../services/portainer')
      const { resolveEffectiveImageRef } = await import('../../services/composeResolver')
      const { normalizeImageRef } = await import('../../services/imageVersion')

      const mockGetStacks = getStacksForEnvironment as ReturnType<typeof vi.fn>
      const mockResolve = resolveEffectiveImageRef as ReturnType<typeof vi.fn>

      mockGetStacks.mockReturnValue(
        Promise.resolve([makeDiscovered({
          portainerStackId: 10,
          services: [
            { containerName: 'myapp_plex_1', image: rawDigest, digest: rawDigest, state: 'running', composeService: 'plex' },
          ],
        })])
      )
      mockResolve.mockResolvedValue({
        image: rawDigest,
        ref: normalizeImageRef(rawDigest),
        resolutionAttempted: true,
        resolved: false,
      })

      const res = await request(testServer.server).get('/api/stacks?environmentId=1')

      expect(res.status).toBe(200)
      expect(res.body[0].images[0].isUntracked).toBe(true)
      expect(res.body[0].images[0].name).toBe(rawDigest)
    })

    it('digest brut sur stack non managée (portainerStackId null) → pas de tentative de résolution', async () => {
      const { getStacksForEnvironment } = await import('../../services/portainer')
      const { resolveEffectiveImageRef } = await import('../../services/composeResolver')

      const mockGetStacks = getStacksForEnvironment as ReturnType<typeof vi.fn>
      const mockResolve = resolveEffectiveImageRef as ReturnType<typeof vi.fn>

      mockGetStacks.mockReturnValue(
        Promise.resolve([makeDiscovered({
          isManaged: false,
          portainerStackId: null,
          services: [
            { containerName: 'myapp_plex_1', image: rawDigest, digest: rawDigest, state: 'running', composeService: 'plex' },
          ],
        })])
      )

      const res = await request(testServer.server).get('/api/stacks?environmentId=1')

      expect(res.status).toBe(200)
      expect(mockResolve).not.toHaveBeenCalled()
      expect(res.body[0].images[0].isUntracked).toBe(true)
    })
  })

  describe('hissage calculé service par service', () => {
    function twoServices() {
      return makeDiscovered({
        services: [
          { containerName: 'myapp_web_1', image: 'nginx:1.27', imageId: 'sha256:id-web', digest: 'sha256:web', state: 'running' },
          { containerName: 'myapp_db_1', image: 'postgres:17', imageId: 'sha256:id-db', digest: 'sha256:db-old', state: 'running' },
        ],
      })
    }

    it('un service en error et un autre en mise à jour → badge error, mais hissable', async () => {
      const { getStacksForEnvironment } = await import('../../services/portainer')
      const { getRemoteDigest } = await import('../../services/registry')
      vi.mocked(getStacksForEnvironment).mockResolvedValue([twoServices()])
      vi.mocked(getRemoteDigest).mockImplementation(({ image }) => Promise.resolve(
        image === 'nginx:1.27'
          ? { digest: null, configDigest: null, checkedAt: new Date().toISOString(), fromCache: false, fetchFailed: true }
          : { digest: 'sha256:db-new', configDigest: null, checkedAt: new Date().toISOString(), fromCache: false, fetchFailed: false }
      ))

      const res = await request(testServer.server).get('/api/stacks?environmentId=1')

      expect(res.status).toBe(200)
      expect(res.body[0].status).toBe('error')
      expect(res.body[0].hoistable).toBe(true)
      expect(res.body[0].hoistBlocker).toBeNull()
    })

    it('hissage déjà en cours pour la stack → blocage deploying, non hissable', async () => {
      const { getStacksForEnvironment } = await import('../../services/portainer')
      const { getRemoteDigest } = await import('../../services/registry')
      const { getActiveDeployStackIds } = await import('../../services/deployQueue')
      vi.mocked(getStacksForEnvironment).mockResolvedValue([twoServices()])
      vi.mocked(getRemoteDigest).mockResolvedValue(
        { digest: 'sha256:db-new', configDigest: null, checkedAt: new Date().toISOString(), fromCache: false, fetchFailed: false }
      )
      vi.mocked(getActiveDeployStackIds).mockResolvedValueOnce(new Set([1]))

      const res = await request(testServer.server).get('/api/stacks?environmentId=1')

      expect(res.body[0].status).toBe('update-available')
      expect(res.body[0].hoistBlocker).toBe('deploying')
      expect(res.body[0].hoistable).toBe(false)
      expect(getActiveDeployStackIds).toHaveBeenCalledWith(1)
    })
  })
})
