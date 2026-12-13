import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'

vi.mock('../../config/env', () => ({
  env: {
    PORTAINER_URL: 'http://portainer.test',
    DOCKERHUB_USERNAME: undefined,
    DOCKERHUB_TOKEN: undefined,
  },
}))

vi.mock('../../logger', () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
  },
}))

vi.mock('../../services/portainer', () => ({
  getImageInspection: vi.fn(),
}))

vi.mock('../../services/registryClients/ociClient', () => ({
  getOciManifestDigest: vi.fn(),
}))

// registry.ts n'importait pas hostGuard.ts avant la Partie B - sans ce mock, toute image à
// hôte explicite non reconnu (kind: oci-generic depuis D3) déclencherait une vraie résolution
// DNS non déterministe pendant les tests (voir les deux tests "hôte non reconnu" ci-dessous,
// réécrits pour dépendre explicitement de ce mock plutôt que du hasard d'un NXDOMAIN réel sur
// myregistry.example.com).
vi.mock('../../services/registryClients/hostGuard', () => ({
  resolveAndValidateHost: vi.fn(),
  buildPinnedDispatcher: vi.fn(),
  asValidatedHost: vi.fn((host: string) => host),
}))

function makeSelectChain(result: unknown) {
  const chain = {
    select: vi.fn(() => chain),
    where: vi.fn(() => chain),
    executeTakeFirst: vi.fn().mockResolvedValue(result),
  }
  return chain
}

vi.mock('../../db/client', () => ({
  db: {
    selectFrom: vi.fn().mockReturnValue(makeSelectChain(null)),
    insertInto: vi.fn().mockReturnValue({
      values: vi.fn().mockReturnValue({
        onConflict: vi.fn().mockReturnValue({
          execute: vi.fn().mockResolvedValue(undefined),
        }),
      }),
    }),
  },
}))

describe('registry service', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  describe('getRemoteDigest', () => {
    describe('Docker Hub - flux unifié via ociClient (registry-1.docker.io)', () => {
      it('appelle ociClient avec registryHost registry-1.docker.io et retourne le digest', async () => {
        const { getOciManifestDigest } = await import('../../services/registryClients/ociClient')
        const mockOci = getOciManifestDigest as ReturnType<typeof vi.fn>
        mockOci.mockResolvedValueOnce({ digest: 'sha256:abc123def456', fetchFailed: false, errorKind: null })

        const { getRemoteDigest } = await import('../../services/registry')
        const result = await getRemoteDigest({ image: 'nginx:latest', environmentId: 1, imageId: 'img-1', forceRefresh: true })

        expect(result.digest).toBe('sha256:abc123def456')
        expect(result.fromCache).toBe(false)
        expect(result.fetchFailed).toBe(false)
        expect(mockOci).toHaveBeenCalledWith(
          expect.objectContaining({ registryHost: 'registry-1.docker.io', repository: 'library/nginx', tag: 'latest' })
        )
      })

      it('errorKind network-error → fetchFailed: true, log ERROR', async () => {
        const { getOciManifestDigest } = await import('../../services/registryClients/ociClient')
        const mockOci = getOciManifestDigest as ReturnType<typeof vi.fn>
        mockOci.mockResolvedValueOnce({ digest: null, fetchFailed: true, errorKind: 'network-error' })

        const { getRemoteDigest } = await import('../../services/registry')
        const result = await getRemoteDigest({ image: 'nginx:latest', environmentId: 1, imageId: 'img-1', forceRefresh: true })

        expect(result.digest).toBeNull()
        expect(result.fetchFailed).toBe(true)

        const { logger } = await import('../../logger')
        expect(logger.error).toHaveBeenCalled()
      })

      it("hôte de registre non reconnu (oci-generic, Partie B) mais rejeté par la garde SSRF → fetchFailed: false (verdict untracked permanent, pas un échec)", async () => {
        const { resolveAndValidateHost } = await import('../../services/registryClients/hostGuard')
        const mockValidate = resolveAndValidateHost as ReturnType<typeof vi.fn>
        mockValidate.mockResolvedValueOnce({ rejected: true, kind: 'blocked-range', reason: 'blocked-range:private:10.0.0.5' })

        const { getRemoteDigest } = await import('../../services/registry')
        const result = await getRemoteDigest({
          image: 'myregistry.example.com/myorg/myapp:latest',
          environmentId: 1,
          imageId: 'img-1',
          forceRefresh: true,
        })

        expect(result.fetchFailed).toBe(false)
        expect(mockValidate).toHaveBeenCalledWith('myregistry.example.com')
        const { getOciManifestDigest } = await import('../../services/registryClients/ociClient')
        expect(getOciManifestDigest).not.toHaveBeenCalled()
      })

      it('retourne depuis le cache si valide (aucun appel ociClient)', async () => {
        const { db } = await import('../../db/client')
        const mockSelect = db.selectFrom as ReturnType<typeof vi.fn>
        mockSelect.mockReturnValueOnce(makeSelectChain({
          remote_digest: 'sha256:cached',
          checked_at: new Date().toISOString(),
          cache_stale: 0,
          resolution_status: null,
        }))

        const { getOciManifestDigest } = await import('../../services/registryClients/ociClient')
        const mockOci = getOciManifestDigest as ReturnType<typeof vi.fn>

        const { getRemoteDigest } = await import('../../services/registry')
        const result = await getRemoteDigest({ image: 'nginx:latest', environmentId: 1, imageId: 'img-1' })

        expect(result.digest).toBe('sha256:cached')
        expect(result.fromCache).toBe(true)
        expect(mockOci).not.toHaveBeenCalled()
      })

      it('hôte de registre non reconnu (oci-generic) rejeté par la garde SSRF → digest null', async () => {
        const { resolveAndValidateHost } = await import('../../services/registryClients/hostGuard')
        const mockValidate = resolveAndValidateHost as ReturnType<typeof vi.fn>
        mockValidate.mockResolvedValueOnce({ rejected: true, kind: 'dns-failure', reason: 'dns-lookup-failed: ENOTFOUND' })

        const { getOciManifestDigest } = await import('../../services/registryClients/ociClient')
        const mockOci = getOciManifestDigest as ReturnType<typeof vi.fn>

        const { getRemoteDigest } = await import('../../services/registry')
        const result = await getRemoteDigest({
          image: 'myregistry.example.com/myorg/myapp:latest',
          environmentId: 1,
          imageId: 'img-1',
          forceRefresh: true,
        })

        expect(result.digest).toBeNull()
        expect(mockOci).not.toHaveBeenCalled()
      })

      it('digest pur "sha256:<hash>" sans repo → untracked, aucun appel réseau', async () => {
        const pureDigest = `sha256:${'c'.repeat(64)}`
        const { getOciManifestDigest } = await import('../../services/registryClients/ociClient')
        const mockOci = getOciManifestDigest as ReturnType<typeof vi.fn>

        const { getRemoteDigest } = await import('../../services/registry')
        const result = await getRemoteDigest({ image: pureDigest, environmentId: 1, imageId: 'img-1', forceRefresh: true })

        expect(result.digest).toBeNull()
        expect(mockOci).not.toHaveBeenCalled()
      })

      describe('rate-limit (errorKind: rate-limit) - cooldown 6h persisté, PAS un échec générique', () => {
        it('avec une ligne de cache préexistante → retourne le digest stale déjà connu, persiste rate_limited_until, log INFO (pas ERROR)', async () => {
          const { db } = await import('../../db/client')
          // forceRefresh=true → skip la branche TTL, mais getCacheRow() est toujours appelé en
          // premier (une seule fois) pour le check resolution_status ; son résultat (passé en
          // paramètre à resolveDockerHubDigest) sert de fallback "stale" en cas de rate-limit,
          // sans second aller-retour DB.
          const mockSelect = db.selectFrom as ReturnType<typeof vi.fn>
          mockSelect.mockReturnValueOnce(makeSelectChain({
            remote_digest: 'sha256:stale',
            checked_at: new Date(Date.now() - 7200000).toISOString(),
          }))

          const { getOciManifestDigest } = await import('../../services/registryClients/ociClient')
          const mockOci = getOciManifestDigest as ReturnType<typeof vi.fn>
          mockOci.mockResolvedValueOnce({ digest: null, fetchFailed: true, errorKind: 'rate-limit' })

          const before = Date.now()
          const { getRemoteDigest } = await import('../../services/registry')
          const result = await getRemoteDigest({ image: 'nginx:latest', environmentId: 1, imageId: 'img-1', forceRefresh: true })
          const after = Date.now()

          const { logger } = await import('../../logger')
          expect(logger.info).toHaveBeenCalledWith(
            expect.anything(),
            expect.stringContaining('(see docs/errors.md#e012)')
          )
          expect(logger.error).not.toHaveBeenCalled()
          expect(result.digest).toBe('sha256:stale')
          // Depuis V1.4 (2026-11) : comparaison sur le dernier digest connu, signalée en échec
          // ('rate-limited') pour que toute lecture affiche « Erreur » avec sa cause.
          expect(result.fetchFailed).toBe(true)
          expect(result.failure).toBe('rate-limited')

          const insertInto = db.insertInto as ReturnType<typeof vi.fn>
          expect(insertInto).toHaveBeenCalledWith('image_digest_cache')
          const insertedValues = insertInto.mock.results[0].value as { values: ReturnType<typeof vi.fn> }
          expect(insertedValues.values).toHaveBeenCalledWith(
            expect.objectContaining({
              image_name: 'library/nginx:latest',
              environment_id: 1,
              rate_limited_until: expect.any(String),
              last_fetch_error: 'rate_limited',
            })
          )

          const persistedUntil = new Date(
            (insertedValues.values.mock.calls[0][0] as { rate_limited_until: string }).rate_limited_until
          ).getTime()
          const sixHoursMs = 6 * 60 * 60 * 1000
          expect(persistedUntil).toBeGreaterThanOrEqual(before + sixHoursMs - 1000)
          expect(persistedUntil).toBeLessThanOrEqual(after + sixHoursMs + 1000)
        })

        // Cas limite : une image encore jamais résolue (aucune ligne image_digest_cache
        // préexistante) qui se fait rate-limiter dès son tout premier appel. Jusqu'en 2026-11 le
        // résultat était fetchFailed: false (digest null) et seul rate_limited_until, relu par
        // la vue, évitait un « à jour » silencieux ; V1.4 en fait un échec explicite
        // ('rate-limited'), comme tout 429.
        it("premier appel jamais résolu (aucune ligne cache préexistante) + rate-limit immédiat → digest: null, fetchFailed: true ('rate-limited'), rate_limited_until persisté en base", async () => {
          const { db } = await import('../../db/client')
          const mockSelect = db.selectFrom as ReturnType<typeof vi.fn>
          mockSelect.mockReturnValueOnce(makeSelectChain(null))

          const { getOciManifestDigest } = await import('../../services/registryClients/ociClient')
          const mockOci = getOciManifestDigest as ReturnType<typeof vi.fn>
          mockOci.mockResolvedValueOnce({ digest: null, fetchFailed: true, errorKind: 'rate-limit' })

          const { getRemoteDigest } = await import('../../services/registry')
          const result = await getRemoteDigest({ image: 'nginx:latest', environmentId: 1, imageId: 'img-1', forceRefresh: true })

          const { logger } = await import('../../logger')
          expect(result.digest).toBeNull()
          expect(result.fetchFailed).toBe(true)
          expect(result.failure).toBe('rate-limited')
          expect(result.fromCache).toBe(false)
          expect(logger.info).toHaveBeenCalled()
          expect(logger.error).not.toHaveBeenCalled()

          const insertInto = db.insertInto as ReturnType<typeof vi.fn>
          expect(insertInto).toHaveBeenCalledWith('image_digest_cache')
          const insertedValues = insertInto.mock.results[0].value as { values: ReturnType<typeof vi.fn> }
          expect(insertedValues.values).toHaveBeenCalledWith(
            expect.objectContaining({ image_name: 'library/nginx:latest', rate_limited_until: expect.any(String) })
          )
        })
      })

      it('images privées avec credentials configurées → tokenCredentials transmis à ociClient', async () => {
        const { env } = await import('../../config/env')
        // @ts-expect-error -- override mock
        env.DOCKERHUB_USERNAME = 'myuser'
        // @ts-expect-error -- override mock
        env.DOCKERHUB_TOKEN = 'mytoken'

        const { getOciManifestDigest } = await import('../../services/registryClients/ociClient')
        const mockOci = getOciManifestDigest as ReturnType<typeof vi.fn>
        mockOci.mockResolvedValueOnce({ digest: 'sha256:private', fetchFailed: false, errorKind: null })

        const { getRemoteDigest } = await import('../../services/registry')
        await getRemoteDigest({ image: 'myorg/privateapp:latest', environmentId: 1, imageId: 'img-1', forceRefresh: true })

        expect(mockOci).toHaveBeenCalledWith(
          expect.objectContaining({ tokenCredentials: { username: 'myuser', password: 'mytoken' } })
        )

        // Restore
        // @ts-expect-error -- restore mock
        env.DOCKERHUB_USERNAME = undefined
        // @ts-expect-error -- restore mock
        env.DOCKERHUB_TOKEN = undefined
      })

      it('pas de credentials configurées → tokenCredentials undefined transmis à ociClient (flux anonyme)', async () => {
        const { getOciManifestDigest } = await import('../../services/registryClients/ociClient')
        const mockOci = getOciManifestDigest as ReturnType<typeof vi.fn>
        mockOci.mockResolvedValueOnce({ digest: 'sha256:anon', fetchFailed: false, errorKind: null })

        const { getRemoteDigest } = await import('../../services/registry')
        await getRemoteDigest({ image: 'nginx:latest', environmentId: 1, imageId: 'img-1', forceRefresh: true })

        expect(mockOci).toHaveBeenCalledWith(expect.objectContaining({ tokenCredentials: undefined }))
      })

      it('platform transmis tel quel à ociClient (sélection multi-arch déléguée entièrement à ociClient.ts)', async () => {
        const { getOciManifestDigest } = await import('../../services/registryClients/ociClient')
        const mockOci = getOciManifestDigest as ReturnType<typeof vi.fn>
        mockOci.mockResolvedValueOnce({ digest: 'sha256:arm64', fetchFailed: false, errorKind: null })

        const { getRemoteDigest } = await import('../../services/registry')
        const result = await getRemoteDigest({
          image: 'prom/node-exporter:latest',
          environmentId: 1,
          imageId: 'img-1',
          platform: { architecture: 'arm64', os: 'linux' },
          forceRefresh: true,
        })

        expect(result.digest).toBe('sha256:arm64')
        expect(mockOci).toHaveBeenCalledWith(expect.objectContaining({ platform: { architecture: 'arm64', os: 'linux' } }))
      })

      it('scope le cache par environnement - clé de lookup inclut environment_id', async () => {
        const { db } = await import('../../db/client')
        const mockSelect = db.selectFrom as ReturnType<typeof vi.fn>
        const chain = makeSelectChain(null)
        mockSelect.mockReturnValueOnce(chain)

        const { getOciManifestDigest } = await import('../../services/registryClients/ociClient')
        const mockOci = getOciManifestDigest as ReturnType<typeof vi.fn>
        mockOci.mockResolvedValueOnce({ digest: 'sha256:env1', fetchFailed: false, errorKind: null })

        const { getRemoteDigest } = await import('../../services/registry')
        await getRemoteDigest({ image: 'nginx:latest', environmentId: 42, imageId: 'img-1' })

        expect(chain.where).toHaveBeenCalledWith('image_name', '=', 'library/nginx:latest')
        expect(chain.where).toHaveBeenCalledWith('environment_id', '=', 42)
      })

      describe('résolution des images mono-mot locales (library/ ambigu)', () => {
        it('nginx:latest réussit via library/nginx → getImageInspection jamais appelé (non-régression)', async () => {
          const { getOciManifestDigest } = await import('../../services/registryClients/ociClient')
          const mockOci = getOciManifestDigest as ReturnType<typeof vi.fn>
          mockOci.mockResolvedValueOnce({ digest: 'sha256:ok', fetchFailed: false, errorKind: null })

          const { getRemoteDigest } = await import('../../services/registry')
          const { getImageInspection } = await import('../../services/portainer')
          await getRemoteDigest({ image: 'nginx:latest', environmentId: 1, imageId: 'img-1', forceRefresh: true })

          expect(getImageInspection).not.toHaveBeenCalled()
        })

        it('image namespacée Docker Hub à 2 segments (someuser/monimage) - errorKind not-found → comportement inchangé, getImageInspection jamais appelé', async () => {
          const { getOciManifestDigest } = await import('../../services/registryClients/ociClient')
          const mockOci = getOciManifestDigest as ReturnType<typeof vi.fn>
          mockOci.mockResolvedValueOnce({ digest: null, fetchFailed: false, errorKind: 'not-found' })

          const { getRemoteDigest } = await import('../../services/registry')
          const { getImageInspection } = await import('../../services/portainer')
          const result = await getRemoteDigest({
            image: 'someuser/monimage:latest',
            environmentId: 1,
            imageId: 'img-1',
            forceRefresh: true,
          })

          expect(result.digest).toBeNull()
          expect(result.fetchFailed).toBe(false)
          expect(getImageInspection).not.toHaveBeenCalled()
        })

        // Sous l'ancien flux, un 401 pouvait survenir soit à l'étape token (fetchDockerHubToken)
        // soit à l'étape manifest (fetchDigestFromHub), et le gate isSingleWordLibraryPrefixed
        // devait être re-vérifié pour les deux. Sous le flux unifié, ociClient encapsule
        // entièrement les deux étapes et ne renvoie qu'un seul errorKind final - la distinction
        // token-step vs manifest-step n'existe plus comme deux chemins de code séparés côté
        // registry.ts, donc plus besoin de deux tests symétriques pour ça : un seul suffit.
        it('image namespacée (someuser/monimage) - errorKind auth-failed → comportement inchangé (pas ambigu), getImageInspection jamais appelé', async () => {
          const { getOciManifestDigest } = await import('../../services/registryClients/ociClient')
          const mockOci = getOciManifestDigest as ReturnType<typeof vi.fn>
          mockOci.mockResolvedValueOnce({ digest: null, fetchFailed: true, errorKind: 'auth-failed' })

          const { getRemoteDigest } = await import('../../services/registry')
          const { getImageInspection } = await import('../../services/portainer')
          const result = await getRemoteDigest({
            image: 'someuser/monimage:latest',
            environmentId: 1,
            imageId: 'img-1',
            forceRefresh: true,
          })

          expect(result.fetchFailed).toBe(true)
          expect(getImageInspection).not.toHaveBeenCalled()
        })

        it('image mono-mot - errorKind access-denied → resolveLibraryPrefixFailure déclenché (getImageInspection appelé)', async () => {
          const { getOciManifestDigest } = await import('../../services/registryClients/ociClient')
          const mockOci = getOciManifestDigest as ReturnType<typeof vi.fn>
          mockOci.mockResolvedValueOnce({ digest: null, fetchFailed: false, errorKind: 'access-denied' })

          const { getImageInspection } = await import('../../services/portainer')
          const mockInspect = getImageInspection as ReturnType<typeof vi.fn>
          mockInspect.mockResolvedValueOnce({ repoDigests: [] })

          const { getRemoteDigest } = await import('../../services/registry')
          const result = await getRemoteDigest({
            image: 'demo-site-portal:latest',
            environmentId: 1,
            imageId: 'img-local-1',
            forceRefresh: true,
          })

          expect(getImageInspection).toHaveBeenCalledWith(1, 'img-local-1')
          expect(result.fetchFailed).toBe(false)
        })

        it('image mono-mot - errorKind not-found → resolveLibraryPrefixFailure déclenché également (symétrie avec access-denied)', async () => {
          const { getOciManifestDigest } = await import('../../services/registryClients/ociClient')
          const mockOci = getOciManifestDigest as ReturnType<typeof vi.fn>
          mockOci.mockResolvedValueOnce({ digest: null, fetchFailed: false, errorKind: 'not-found' })

          const { getImageInspection } = await import('../../services/portainer')
          const mockInspect = getImageInspection as ReturnType<typeof vi.fn>
          mockInspect.mockResolvedValueOnce({ repoDigests: [] })

          const { getRemoteDigest } = await import('../../services/registry')
          const result = await getRemoteDigest({
            image: 'demo-site-portal:latest',
            environmentId: 1,
            imageId: 'img-local-1',
            forceRefresh: true,
          })

          expect(getImageInspection).toHaveBeenCalledWith(1, 'img-local-1')
          expect(result.fetchFailed).toBe(false)
        })

        it('image mono-mot, access-denied, RepoDigests vide → isUntracked confirmé, resolution_status: local écrit en base', async () => {
          const { getOciManifestDigest } = await import('../../services/registryClients/ociClient')
          const mockOci = getOciManifestDigest as ReturnType<typeof vi.fn>
          mockOci.mockResolvedValueOnce({ digest: null, fetchFailed: false, errorKind: 'access-denied' })

          const { getImageInspection } = await import('../../services/portainer')
          const mockInspect = getImageInspection as ReturnType<typeof vi.fn>
          mockInspect.mockResolvedValueOnce({ repoDigests: [] })

          const { db } = await import('../../db/client')
          const { getRemoteDigest } = await import('../../services/registry')
          const result = await getRemoteDigest({
            image: 'demo-site-portal:latest',
            environmentId: 1,
            imageId: 'img-local-1',
            forceRefresh: true,
          })

          expect(result.fetchFailed).toBe(false)
          expect(result.digest).toBeNull()

          const insertInto = db.insertInto as ReturnType<typeof vi.fn>
          const insertedValues = insertInto.mock.results[0].value as { values: ReturnType<typeof vi.fn> }
          expect(insertedValues.values).toHaveBeenCalledWith(
            expect.objectContaining({
              image_name: 'library/demo-site-portal:latest',
              environment_id: 1,
              resolution_status: 'local',
            })
          )
        })

        it('même image resondée avec resolution_status: local déjà en cache → aucun appel ociClient, aucun appel Portainer', async () => {
          const { db } = await import('../../db/client')
          const mockSelect = db.selectFrom as ReturnType<typeof vi.fn>
          mockSelect.mockReturnValueOnce(makeSelectChain({
            remote_digest: null,
            checked_at: new Date().toISOString(),
            cache_stale: 0,
            resolution_status: 'local',
          }))

          const { getOciManifestDigest } = await import('../../services/registryClients/ociClient')
          const mockOci = getOciManifestDigest as ReturnType<typeof vi.fn>

          const { getRemoteDigest } = await import('../../services/registry')
          const { getImageInspection } = await import('../../services/portainer')
          const result = await getRemoteDigest({
            image: 'demo-site-portal:latest',
            environmentId: 1,
            imageId: 'img-local-1',
            forceRefresh: true,
          })

          expect(result.fromCache).toBe(true)
          expect(result.fetchFailed).toBe(false)
          expect(mockOci).not.toHaveBeenCalled()
          expect(getImageInspection).not.toHaveBeenCalled()
        })

        // V1.7 : shipkeeper:test sur host-a (docker load, containerd image store) - RepoDigests porte
        // le digest local lui-même. La réponse de Docker Hub suffit : 'absent', jamais 'failed'.
        it.each([
          { title: 'RepoDigests non vide (containerd : digest local lui-même)', inspection: { repoDigests: ['shipkeeper@sha256:8b20212278bedac99d949133f624254b0b9a561af382f2fdefee1a76a94a0e86'] } },
          { title: 'inspection Portainer en échec', inspection: null },
        ])('image mono-mot, access-denied, $title → resolution_status absent, fetchFailed false, aucun échec marqué', async ({ inspection }) => {
          const { getOciManifestDigest } = await import('../../services/registryClients/ociClient')
          const mockOci = getOciManifestDigest as ReturnType<typeof vi.fn>
          mockOci.mockResolvedValueOnce({ digest: null, fetchFailed: false, errorKind: 'access-denied' })

          const { getImageInspection } = await import('../../services/portainer')
          const mockInspect = getImageInspection as ReturnType<typeof vi.fn>
          mockInspect.mockResolvedValueOnce(inspection)

          const { db } = await import('../../db/client')
          const { getRemoteDigest } = await import('../../services/registry')
          const result = await getRemoteDigest({
            image: 'shipkeeper:test',
            environmentId: 3,
            imageId: 'sha256:8b20212278bedac99d949133f624254b0b9a561af382f2fdefee1a76a94a0e86',
            forceRefresh: true,
          })

          expect(result).toMatchObject({ digest: null, fetchFailed: false, verdict: 'absent' })
          expect(result.failure).toBeUndefined()
          const insertInto = db.insertInto as ReturnType<typeof vi.fn>
          expect(insertInto).toHaveBeenCalledTimes(1)
          const insertedValues = insertInto.mock.results[0].value as { values: ReturnType<typeof vi.fn> }
          expect(insertedValues.values).toHaveBeenCalledWith(expect.objectContaining({ image_name: 'library/shipkeeper:test', resolution_status: 'absent' }))
          expect(insertedValues.values).not.toHaveBeenCalledWith(expect.objectContaining({ last_fetch_error: 'failed' }))
        })

        it('image mono-mot, identifiants Docker Hub rejetés (auth-failed) → registry_error, getImageInspection jamais appelé', async () => {
          const { getOciManifestDigest } = await import('../../services/registryClients/ociClient')
          const mockOci = getOciManifestDigest as ReturnType<typeof vi.fn>
          mockOci.mockResolvedValueOnce({ digest: null, fetchFailed: true, errorKind: 'auth-failed' })

          const { db } = await import('../../db/client')
          const { getRemoteDigest } = await import('../../services/registry')
          const { getImageInspection } = await import('../../services/portainer')
          const result = await getRemoteDigest({ image: 'shipkeeper:test', environmentId: 3, imageId: 'img-1', forceRefresh: true })

          expect(result).toMatchObject({ fetchFailed: true, failure: 'registry' })
          expect(getImageInspection).not.toHaveBeenCalled()
          const insertInto = db.insertInto as ReturnType<typeof vi.fn>
          const insertedValues = insertInto.mock.results[0].value as { values: ReturnType<typeof vi.fn> }
          expect(insertedValues.values).toHaveBeenCalledWith(expect.objectContaining({ resolution_status: 'registry_error' }))
        })
      })

      describe('verdict absent (V1.7) : confirmé une fois, pas redemandé à chaque sondage', () => {
        it.each([
          { title: 'not-found (tag ou dépôt inexistant)', errorKind: 'not-found' },
          { title: 'access-denied (absent ou privé)', errorKind: 'access-denied' },
        ])('image namespacée, $title → resolution_status absent, fetchFailed false', async ({ errorKind }) => {
          const { getOciManifestDigest } = await import('../../services/registryClients/ociClient')
          const mockOci = getOciManifestDigest as ReturnType<typeof vi.fn>
          mockOci.mockResolvedValueOnce({ digest: null, configDigest: null, fetchFailed: false, errorKind })

          const { db } = await import('../../db/client')
          const { getRemoteDigest } = await import('../../services/registry')
          const result = await getRemoteDigest({ image: 'ghcr.io/myorg/private-app:1.0', environmentId: 1, imageId: 'img-1', forceRefresh: true })

          expect(result).toMatchObject({ digest: null, fetchFailed: false, verdict: 'absent' })
          const insertInto = db.insertInto as ReturnType<typeof vi.fn>
          const insertedValues = insertInto.mock.results[0].value as { values: ReturnType<typeof vi.fn> }
          expect(insertedValues.values).toHaveBeenCalledWith(expect.objectContaining({ resolution_status: 'absent' }))
        })

        it('verdict absent récent en cache → aucun appel au registre', async () => {
          const { db } = await import('../../db/client')
          const mockSelect = db.selectFrom as ReturnType<typeof vi.fn>
          mockSelect.mockReturnValueOnce(makeSelectChain({
            remote_digest: null, checked_at: new Date().toISOString(), cache_stale: 0, resolution_status: 'absent',
          }))
          const { getOciManifestDigest } = await import('../../services/registryClients/ociClient')

          const { getRemoteDigest } = await import('../../services/registry')
          const result = await getRemoteDigest({ image: 'shipkeeper:test', environmentId: 3, imageId: 'img-1', retryFailures: true })

          expect(result).toMatchObject({ fetchFailed: false, verdict: 'absent', fromCache: true })
          expect(getOciManifestDigest).not.toHaveBeenCalled()
        })

        afterEach(() => {
          vi.useRealTimers()
        })

        it.each([
          { title: 'verdict de plus de 7 jours', checkedAt: () => new Date().toISOString(), advanceMs: 8 * 24 * 60 * 60 * 1000, forceRefresh: false },
          // Seul moment où DOCKERHUB_USERNAME/TOKEN peuvent changer : une image privée peut devenir lisible.
          { title: 'verdict antérieur au démarrage du processus', checkedAt: () => new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(), advanceMs: 0, forceRefresh: false },
          { title: 'forceRefresh', checkedAt: () => new Date().toISOString(), advanceMs: 0, forceRefresh: true },
        ])('$title → le registre est redemandé', async ({ checkedAt, advanceMs, forceRefresh }) => {
          const { getRemoteDigest } = await import('../../services/registry')
          const verdictAt = checkedAt()
          if (advanceMs > 0) {
            vi.useFakeTimers({ toFake: ['Date'] })
            vi.setSystemTime(Date.now() + advanceMs)
          }
          const { db } = await import('../../db/client')
          const mockSelect = db.selectFrom as ReturnType<typeof vi.fn>
          mockSelect.mockReturnValueOnce(makeSelectChain({
            remote_digest: null, checked_at: verdictAt, cache_stale: 0, resolution_status: 'absent',
          }))
          const { getOciManifestDigest } = await import('../../services/registryClients/ociClient')
          const mockOci = getOciManifestDigest as ReturnType<typeof vi.fn>
          mockOci.mockResolvedValueOnce({ digest: 'sha256:pub', configDigest: 'sha256:cfg', fetchFailed: false, errorKind: null })

          const result = await getRemoteDigest({ image: 'myuser/app:1.0', environmentId: 3, imageId: 'img-1', forceRefresh })

          expect(mockOci).toHaveBeenCalledTimes(1)
          expect(result).toMatchObject({ digest: 'sha256:pub', fetchFailed: false })
          expect(result.verdict).toBeUndefined()
        })
      })
    })

    // D1 (chantier "digest local via config.digest sur hôtes sans containerd image store",
    // rapport d'investigation host-c du 2026-08-21) : remote_config_digest doit toujours être
    // persisté aux côtés de remote_digest sur une résolution OCI réussie, quel que soit le
    // registre - extraction gratuite (corps déjà reçu), pas un appel réseau supplémentaire.
    // Digests réels capturés lors de l'investigation (tensorchord/pgvecto-rs:pg14-v0.2.0,
    // Docker Hub) - pas une fixture inventée.
    describe('remote_config_digest (D1) - repli config.digest', () => {
      it('succès OCI → configDigest transmis par ociClient est persisté dans remote_config_digest', async () => {
        const { getOciManifestDigest } = await import('../../services/registryClients/ociClient')
        const mockOci = getOciManifestDigest as ReturnType<typeof vi.fn>
        mockOci.mockResolvedValueOnce({
          digest: 'sha256:7a0a6267337b4b25e5f3e8d97bc687e8c8cb0db9e8e16e918dac1aea5094c044',
          configDigest: 'sha256:3062a7ddd658eee20fcc428853dd34c23c7ad95fb48e3181922ffef11217389a',
          fetchFailed: false,
          errorKind: null,
        })

        const { db } = await import('../../db/client')
        const { getRemoteDigest } = await import('../../services/registry')
        const result = await getRemoteDigest({
          image: 'tensorchord/pgvecto-rs:pg14-v0.2.0',
          environmentId: 7,
          imageId: 'img-1',
          forceRefresh: true,
        })

        expect(result.configDigest).toBe('sha256:3062a7ddd658eee20fcc428853dd34c23c7ad95fb48e3181922ffef11217389a')

        const insertInto = db.insertInto as ReturnType<typeof vi.fn>
        const insertedValues = insertInto.mock.results[0].value as { values: ReturnType<typeof vi.fn> }
        expect(insertedValues.values).toHaveBeenCalledWith(
          expect.objectContaining({
            remote_config_digest: 'sha256:3062a7ddd658eee20fcc428853dd34c23c7ad95fb48e3181922ffef11217389a',
          })
        )
      })

      it('cache hit (TTL valide) → remote_config_digest relu depuis le cache, aucun nouvel appel ociClient', async () => {
        const { db } = await import('../../db/client')
        const mockSelect = db.selectFrom as ReturnType<typeof vi.fn>
        mockSelect.mockReturnValueOnce(makeSelectChain({
          remote_digest: 'sha256:7a0a6267337b4b25e5f3e8d97bc687e8c8cb0db9e8e16e918dac1aea5094c044',
          remote_config_digest: 'sha256:3062a7ddd658eee20fcc428853dd34c23c7ad95fb48e3181922ffef11217389a',
          checked_at: new Date().toISOString(),
          cache_stale: 0,
          resolution_status: null,
        }))

        const { getOciManifestDigest } = await import('../../services/registryClients/ociClient')
        const mockOci = getOciManifestDigest as ReturnType<typeof vi.fn>

        const { getRemoteDigest } = await import('../../services/registry')
        const result = await getRemoteDigest({
          image: 'tensorchord/pgvecto-rs:pg14-v0.2.0',
          environmentId: 7,
          imageId: 'img-1',
        })

        expect(result.configDigest).toBe('sha256:3062a7ddd658eee20fcc428853dd34c23c7ad95fb48e3181922ffef11217389a')
        expect(result.fromCache).toBe(true)
        expect(mockOci).not.toHaveBeenCalled()
      })
    })

    describe('résolution OCI générique (ghcr/gcr/quay)', () => {
      it.each([
        ['ghcr.io/myorg/myapp:latest', 'ghcr.io'],
        ['gcr.io/myorg/myapp:latest', 'gcr.io'],
        ['quay.io/myorg/myapp:latest', 'quay.io'],
      ])('%s → dispatch vers ociClient avec registryHost %s', async (image, expectedHost) => {
        const { getOciManifestDigest } = await import('../../services/registryClients/ociClient')
        const mockOci = getOciManifestDigest as ReturnType<typeof vi.fn>
        mockOci.mockResolvedValueOnce({ digest: 'sha256:ociok', fetchFailed: false, errorKind: null })

        const { getRemoteDigest } = await import('../../services/registry')
        const result = await getRemoteDigest({ image, environmentId: 1, imageId: 'img-1', forceRefresh: true })

        expect(result.digest).toBe('sha256:ociok')
        expect(result.fetchFailed).toBe(false)
        expect(mockOci).toHaveBeenCalledWith(
          expect.objectContaining({ registryHost: expectedHost, repository: 'myorg/myapp', tag: 'latest' })
        )
      })

      describe('régression - host doublé dans repository passé à ociClient', () => {
        it("repository transmis à getOciManifestDigest ne contient JAMAIS le host - sinon ociClient construirait https://ghcr.io/ghcr.io/myorg/myapp/... (host doublé, 404 garanti)", async () => {
          const { getOciManifestDigest } = await import('../../services/registryClients/ociClient')
          const mockOci = getOciManifestDigest as ReturnType<typeof vi.fn>
          mockOci.mockResolvedValueOnce({ digest: 'sha256:x', fetchFailed: false, errorKind: null })

          const { getRemoteDigest } = await import('../../services/registry')
          await getRemoteDigest({ image: 'ghcr.io/myorg/myapp:latest', environmentId: 1, imageId: 'img-1', forceRefresh: true })

          const callArgs = mockOci.mock.calls[0][0] as { repository: string }
          expect(callArgs.repository).toBe('myorg/myapp')
          expect(callArgs.repository).not.toContain('ghcr.io')
          expect(callArgs.repository.startsWith('ghcr.io/')).toBe(false)
        })

        it("host en CASSE MIXTE dans l'image (GHCR.IO/...) → toujours retiré correctement - origin.hostname (casse brute, jamais lowercased) doit matcher ref.repository (même casse brute), pas la forme canonique lowercase d'OCI_HOST_BY_KIND", async () => {
          const { getOciManifestDigest } = await import('../../services/registryClients/ociClient')
          const mockOci = getOciManifestDigest as ReturnType<typeof vi.fn>
          mockOci.mockResolvedValueOnce({ digest: 'sha256:x', fetchFailed: false, errorKind: null })

          const { getRemoteDigest } = await import('../../services/registry')
          const result = await getRemoteDigest({
            image: 'GHCR.IO/myorg/MyApp:latest',
            environmentId: 1,
            imageId: 'img-1',
            forceRefresh: true,
          })

          expect(result.digest).toBe('sha256:x')
          const callArgs = mockOci.mock.calls[0][0] as { registryHost: string; repository: string }
          // Le host de requête reste la forme canonique lowercase (DNS insensible à la casse,
          // cohérence des logs) - seul le retrait du préfixe dans repository doit suivre la
          // casse brute de l'image, pas cette forme canonique.
          expect(callArgs.registryHost).toBe('ghcr.io')
          expect(callArgs.repository).toBe('myorg/MyApp')
          expect(callArgs.repository.toLowerCase()).not.toContain('ghcr.io')
        })
      })

      it('succès → écrit remote_digest et resolved_registry en cache', async () => {
        const { getOciManifestDigest } = await import('../../services/registryClients/ociClient')
        const mockOci = getOciManifestDigest as ReturnType<typeof vi.fn>
        mockOci.mockResolvedValueOnce({ digest: 'sha256:ghcrdigest', fetchFailed: false, errorKind: null })

        const { db } = await import('../../db/client')
        const { getRemoteDigest } = await import('../../services/registry')
        await getRemoteDigest({ image: 'ghcr.io/myorg/myapp:latest', environmentId: 1, imageId: 'img-1', forceRefresh: true })

        const insertInto = db.insertInto as ReturnType<typeof vi.fn>
        const insertedValues = insertInto.mock.results[0].value as { values: ReturnType<typeof vi.fn> }
        expect(insertedValues.values).toHaveBeenCalledWith(
          expect.objectContaining({
            image_name: 'ghcr.io/myorg/myapp:latest',
            remote_digest: 'sha256:ghcrdigest',
            resolved_registry: 'ghcr',
          })
        )
      })

      it('not-found → digest null, fetchFailed:false, mis en cache comme un succès (parité 404 Docker Hub)', async () => {
        const { getOciManifestDigest } = await import('../../services/registryClients/ociClient')
        const mockOci = getOciManifestDigest as ReturnType<typeof vi.fn>
        mockOci.mockResolvedValueOnce({ digest: null, fetchFailed: false, errorKind: 'not-found' })

        const { db } = await import('../../db/client')
        const { getRemoteDigest } = await import('../../services/registry')
        const result = await getRemoteDigest({ image: 'ghcr.io/myorg/missing:latest', environmentId: 1, imageId: 'img-1', forceRefresh: true })

        expect(result.digest).toBeNull()
        expect(result.fetchFailed).toBe(false)
        const insertInto = db.insertInto as ReturnType<typeof vi.fn>
        expect(insertInto).toHaveBeenCalledWith('image_digest_cache')
      })

      it('network-error → fetchFailed:true, échec marqué last_fetch_error: failed (pas resolution_status), PAS de référence E014 (réservée au rate-limit)', async () => {
        const { getOciManifestDigest } = await import('../../services/registryClients/ociClient')
        const mockOci = getOciManifestDigest as ReturnType<typeof vi.fn>
        mockOci.mockResolvedValueOnce({ digest: null, fetchFailed: true, errorKind: 'network-error' })

        const { db } = await import('../../db/client')
        const { logger } = await import('../../logger')
        const { getRemoteDigest } = await import('../../services/registry')
        const result = await getRemoteDigest({ image: 'ghcr.io/myorg/myapp:latest', environmentId: 1, imageId: 'img-1', forceRefresh: true })

        expect(result.fetchFailed).toBe(true)
        expect(result.failure).toBe('failed')
        const insertInto = db.insertInto as ReturnType<typeof vi.fn>
        const insertedValues = insertInto.mock.results[0]?.value as { values: ReturnType<typeof vi.fn> }
        expect(insertedValues.values).toHaveBeenCalledWith(expect.objectContaining({ last_fetch_error: 'failed' }))
        expect(insertedValues.values).not.toHaveBeenCalledWith(expect.objectContaining({ resolution_status: expect.anything() }))
        expect(logger.error).toHaveBeenCalledWith(
          expect.anything(),
          expect.not.stringContaining('docs/errors.md')
        )
      })

      // Révisé en V1.4 (2026-11) : le 429 GHCR du 2026-11-01 (immich-server:v3.3.5) ne laissait
      // aucune trace et s'affichait « Non surveillée ». ghcr/gcr/quay persistent désormais leur
      // cooldown comme Docker Hub, d'une durée propre (une TTL de cache, pas 6 h).
      it("errorKind rate-limit sur ghcr/gcr/quay → cooldown d'une heure persisté (last_fetch_error: rate_limited), aucune écriture resolution_status", async () => {
        const { getOciManifestDigest } = await import('../../services/registryClients/ociClient')
        const mockOci = getOciManifestDigest as ReturnType<typeof vi.fn>
        mockOci.mockResolvedValueOnce({ digest: null, fetchFailed: true, errorKind: 'rate-limit' })

        const { db } = await import('../../db/client')
        const { logger } = await import('../../logger')
        const { getRemoteDigest } = await import('../../services/registry')
        const result = await getRemoteDigest({ image: 'ghcr.io/myorg/myapp:latest', environmentId: 1, imageId: 'img-1', forceRefresh: true })

        expect(result.fetchFailed).toBe(true)
        expect(result.digest).toBeNull()
        expect(result.failure).toBe('rate-limited')
        expect(logger.error).toHaveBeenCalledWith(
          expect.anything(),
          expect.stringContaining('(see docs/errors.md#e014)')
        )

        const insertInto = db.insertInto as ReturnType<typeof vi.fn>
        const insertedValues = insertInto.mock.results[0]?.value as { values: ReturnType<typeof vi.fn> }
        const values = insertedValues.values.mock.calls[0]?.[0] as { rate_limited_until: string; last_fetch_error: string }
        expect(values.last_fetch_error).toBe('rate_limited')
        const cooldownMs = new Date(values.rate_limited_until).getTime() - Date.now()
        expect(cooldownMs).toBeGreaterThan(59 * 60 * 1000)
        expect(cooldownMs).toBeLessThanOrEqual(60 * 60 * 1000)
        expect(values).not.toHaveProperty('resolution_status')
      })

      it.each(['auth-failed', 'malformed-challenge', 'redirect-refused'] as const)(
        '%s → fetchFailed:true, resolution_status:registry_error écrit avec resolved_registry',
        async errorKind => {
          const { getOciManifestDigest } = await import('../../services/registryClients/ociClient')
          const mockOci = getOciManifestDigest as ReturnType<typeof vi.fn>
          mockOci.mockResolvedValueOnce({ digest: null, fetchFailed: true, errorKind })

          const { db } = await import('../../db/client')
          const { getRemoteDigest } = await import('../../services/registry')
          const result = await getRemoteDigest({ image: 'gcr.io/myorg/myapp:latest', environmentId: 1, imageId: 'img-1', forceRefresh: true })

          expect(result.fetchFailed).toBe(true)
          expect(result.digest).toBeNull()
          const insertInto = db.insertInto as ReturnType<typeof vi.fn>
          const insertedValues = insertInto.mock.results[0].value as { values: ReturnType<typeof vi.fn> }
          expect(insertedValues.values).toHaveBeenCalledWith(
            expect.objectContaining({
              image_name: 'gcr.io/myorg/myapp:latest',
              resolution_status: 'registry_error',
              resolved_registry: 'gcr',
            })
          )
        }
      )

      it('cache TTL frais avec resolution_status:registry_error → retour depuis cache, fetchFailed:true, ociClient jamais appelé', async () => {
        const { db } = await import('../../db/client')
        const mockSelect = db.selectFrom as ReturnType<typeof vi.fn>
        mockSelect.mockReturnValueOnce(makeSelectChain({
          remote_digest: null,
          checked_at: new Date().toISOString(),
          cache_stale: 0,
          resolution_status: 'registry_error',
        }))

        const { getOciManifestDigest } = await import('../../services/registryClients/ociClient')
        const mockOci = getOciManifestDigest as ReturnType<typeof vi.fn>

        const { getRemoteDigest } = await import('../../services/registry')
        const result = await getRemoteDigest({ image: 'quay.io/myorg/myapp:latest', environmentId: 1, imageId: 'img-1' })

        expect(result.fromCache).toBe(true)
        expect(result.fetchFailed).toBe(true)
        expect(mockOci).not.toHaveBeenCalled()
      })

      it('cache TTL frais avec succès normal → fetchFailed:false inchangé (non-régression)', async () => {
        const { db } = await import('../../db/client')
        const mockSelect = db.selectFrom as ReturnType<typeof vi.fn>
        mockSelect.mockReturnValueOnce(makeSelectChain({
          remote_digest: 'sha256:cachedghcr',
          checked_at: new Date().toISOString(),
          cache_stale: 0,
          resolution_status: null,
        }))

        const { getOciManifestDigest } = await import('../../services/registryClients/ociClient')
        const mockOci = getOciManifestDigest as ReturnType<typeof vi.fn>

        const { getRemoteDigest } = await import('../../services/registry')
        const result = await getRemoteDigest({ image: 'ghcr.io/myorg/myapp:latest', environmentId: 1, imageId: 'img-1' })

        expect(result.fromCache).toBe(true)
        expect(result.fetchFailed).toBe(false)
        expect(mockOci).not.toHaveBeenCalled()
      })

      it('platform: undefined pour une image ghcr → passthrough sans erreur (fallback amd64/linux interne à ociClient)', async () => {
        const { getOciManifestDigest } = await import('../../services/registryClients/ociClient')
        const mockOci = getOciManifestDigest as ReturnType<typeof vi.fn>
        mockOci.mockResolvedValueOnce({ digest: 'sha256:noplatform', fetchFailed: false, errorKind: null })

        const { getRemoteDigest } = await import('../../services/registry')
        const result = await getRemoteDigest({
          image: 'ghcr.io/myorg/myapp:latest',
          environmentId: 1,
          imageId: 'img-1',
          forceRefresh: true,
          // platform intentionally omitted - reachable in practice from staleRecheck.ts/deployQueue.ts
        })

        expect(result.digest).toBe('sha256:noplatform')
        expect(mockOci).toHaveBeenCalledWith(expect.objectContaining({ platform: undefined }))
      })
    })

    describe('résolution oci-generic (Partie B) - host arbitraire validé par hostGuard.ts avant tout appel réseau', () => {
      it('host validé par la garde SSRF → getOciManifestDigest appelé avec un registryHost brandé et un dispatcher épinglé sur validation.ip', async () => {
        const { resolveAndValidateHost, buildPinnedDispatcher } = await import('../../services/registryClients/hostGuard')
        const mockValidate = resolveAndValidateHost as ReturnType<typeof vi.fn>
        const mockBuildDispatcher = buildPinnedDispatcher as ReturnType<typeof vi.fn>
        mockValidate.mockResolvedValueOnce({ ip: '93.184.216.34' })
        const dispatcherSentinel = { close: vi.fn() }
        mockBuildDispatcher.mockReturnValueOnce(dispatcherSentinel)

        const { getOciManifestDigest } = await import('../../services/registryClients/ociClient')
        const mockOci = getOciManifestDigest as ReturnType<typeof vi.fn>
        mockOci.mockResolvedValueOnce({ digest: 'sha256:generic', configDigest: null, fetchFailed: false, errorKind: null })

        const { getRemoteDigest } = await import('../../services/registry')
        const result = await getRemoteDigest({
          image: 'self-hosted.example.com/myorg/myapp:latest',
          environmentId: 1,
          imageId: 'img-1',
          forceRefresh: true,
        })

        expect(result.digest).toBe('sha256:generic')
        expect(mockValidate).toHaveBeenCalledWith('self-hosted.example.com')
        expect(mockBuildDispatcher).toHaveBeenCalledWith('93.184.216.34')
        expect(mockOci).toHaveBeenCalledWith(
          expect.objectContaining({
            registryHost: 'self-hosted.example.com',
            repository: 'myorg/myapp',
            tag: 'latest',
            tokenCredentials: undefined,
            registryDispatcher: dispatcherSentinel,
          })
        )
      })

      it('host rejeté par la garde SSRF → errorKind ssrf-blocked SANS jamais appeler getOciManifestDigest', async () => {
        const { resolveAndValidateHost, buildPinnedDispatcher } = await import('../../services/registryClients/hostGuard')
        const mockValidate = resolveAndValidateHost as ReturnType<typeof vi.fn>
        const mockBuildDispatcher = buildPinnedDispatcher as ReturnType<typeof vi.fn>
        mockValidate.mockResolvedValueOnce({ rejected: true, kind: 'blocked-range', reason: 'blocked-range:private:10.0.0.5' })

        const { getOciManifestDigest } = await import('../../services/registryClients/ociClient')
        const mockOci = getOciManifestDigest as ReturnType<typeof vi.fn>

        const { getRemoteDigest } = await import('../../services/registry')
        const result = await getRemoteDigest({
          image: 'self-hosted.example.com/myorg/myapp:latest',
          environmentId: 1,
          imageId: 'img-1',
          forceRefresh: true,
        })

        expect(result.digest).toBeNull()
        expect(result.fetchFailed).toBe(false)
        expect(mockOci).not.toHaveBeenCalled()
        expect(mockBuildDispatcher).not.toHaveBeenCalled()
      })
    })

    describe('applyOciDigestResult - branchement errorKind ssrf-blocked (exercé via getRemoteDigest)', () => {
      it("ssrf-blocked sur un host oci-generic → resolution_status: 'untracked' persisté, fetchFailed: false (verdict permanent, pas un échec)", async () => {
        const { resolveAndValidateHost } = await import('../../services/registryClients/hostGuard')
        const mockValidate = resolveAndValidateHost as ReturnType<typeof vi.fn>
        mockValidate.mockResolvedValueOnce({ rejected: true, kind: 'blocked-range', reason: 'blocked-range:private:10.0.0.5' })

        const { db } = await import('../../db/client')
        const { logger } = await import('../../logger')
        const { getRemoteDigest } = await import('../../services/registry')
        const result = await getRemoteDigest({
          image: 'self-hosted.example.com/myorg/myapp:latest',
          environmentId: 1,
          imageId: 'img-1',
          forceRefresh: true,
        })

        expect(result.fetchFailed).toBe(false)
        expect(logger.error).not.toHaveBeenCalled()
        const insertInto = db.insertInto as ReturnType<typeof vi.fn>
        const insertedValues = insertInto.mock.results[0].value as { values: ReturnType<typeof vi.fn> }
        expect(insertedValues.values).toHaveBeenCalledWith(
          expect.objectContaining({ resolution_status: 'untracked', resolved_registry: 'oci-generic' })
        )
      })

      it("ssrf-blocked sur le REALM d'un host connu (ex. ghcr) → resolution_status: 'registry_error' persisté, fetchFailed: true, logger.error appelé exactement une fois", async () => {
        const { getOciManifestDigest } = await import('../../services/registryClients/ociClient')
        const mockOci = getOciManifestDigest as ReturnType<typeof vi.fn>
        mockOci.mockResolvedValueOnce({ digest: null, configDigest: null, fetchFailed: true, errorKind: 'ssrf-blocked' })

        const { db } = await import('../../db/client')
        const { logger } = await import('../../logger')
        const { getRemoteDigest } = await import('../../services/registry')
        const result = await getRemoteDigest({
          image: 'ghcr.io/myorg/myapp:latest',
          environmentId: 1,
          imageId: 'img-1',
          forceRefresh: true,
        })

        expect(result.fetchFailed).toBe(true)
        expect(logger.error).toHaveBeenCalledTimes(1)
        const insertInto = db.insertInto as ReturnType<typeof vi.fn>
        const insertedValues = insertInto.mock.results[0].value as { values: ReturnType<typeof vi.fn> }
        expect(insertedValues.values).toHaveBeenCalledWith(
          expect.objectContaining({ resolution_status: 'registry_error', resolved_registry: 'ghcr' })
        )
      })
    })
  })

  describe('getResolutionStatus', () => {
    it("retourne 'local' quand la ligne en cache a resolution_status: 'local'", async () => {
      const { db } = await import('../../db/client')
      const mockSelect = db.selectFrom as ReturnType<typeof vi.fn>
      mockSelect.mockReturnValueOnce(makeSelectChain({ resolution_status: 'local' }))

      const { getResolutionStatus } = await import('../../services/registry')
      const result = await getResolutionStatus('library/demo-site-portal:latest', 1)

      expect(result).toBe('local')
    })

    it("retourne null si la ligne n'existe pas ou si resolution_status n'est pas 'local'", async () => {
      const { db } = await import('../../db/client')
      const mockSelect = db.selectFrom as ReturnType<typeof vi.fn>
      mockSelect.mockReturnValueOnce(makeSelectChain(null))

      const { getResolutionStatus } = await import('../../services/registry')
      const result = await getResolutionStatus('library/nginx:latest', 1)

      expect(result).toBeNull()
    })
  })

  // D2/D4 (chantier config.digest, host-c/overlay2 - rapport d'investigation 2026-08-21) :
  // écriture exclusive de routes/stacks.ts (repli config-digest), extraite ici pour
  // partager un seul point d'écriture avec setCachedDigest/setResolutionStatus ci-dessus
  // au lieu d'un insertInto/onConflict hand-roulé dans un fichier de route (/simplify).
  describe('setLocalDigestSourceConfig / setLocalDigestUnavailable', () => {
    // Le mock db.insertInto par défaut (haut de fichier) ne rejoue jamais le callback
    // onConflict - insuffisant ici car doUpdateSet() diffère selon clearsStaleGuard. Ce
    // helper local invoque réellement ce callback, en override ponctuel (mockReturnValueOnce)
    // sans toucher au mock par défaut utilisé par le reste du fichier.
    function captureUpsert() {
      const doUpdateSet = vi.fn()
      const onConflict = vi.fn((cb: (oc: { columns: (c: string[]) => { doUpdateSet: typeof doUpdateSet } }) => unknown) => {
        cb({ columns: () => ({ doUpdateSet }) })
        return { execute: vi.fn().mockResolvedValue(undefined) }
      })
      const values = vi.fn().mockReturnValue({ onConflict })
      return { values, onConflict, doUpdateSet }
    }

    it('setLocalDigestSourceConfig(clearsStaleGuard: false) → doUpdateSet ne touche que local_digest_source, jamais resolution_status', async () => {
      const { db } = await import('../../db/client')
      const chain = captureUpsert()
      ;(db.insertInto as ReturnType<typeof vi.fn>).mockReturnValueOnce(chain)

      const { setLocalDigestSourceConfig } = await import('../../services/registry')
      await setLocalDigestSourceConfig('library/nginx:latest', 1, false)

      expect(chain.values).toHaveBeenCalledWith({
        image_name: 'library/nginx:latest',
        environment_id: 1,
        cache_stale: 0,
        stale_retry_count: 0,
        local_digest_source: 'config',
        resolution_status: null,
      })
      expect(chain.doUpdateSet).toHaveBeenCalledWith({ local_digest_source: 'config' })
    })

    it('setLocalDigestSourceConfig(clearsStaleGuard: true) → doUpdateSet efface aussi resolution_status (repli D4 périmé)', async () => {
      const { db } = await import('../../db/client')
      const chain = captureUpsert()
      ;(db.insertInto as ReturnType<typeof vi.fn>).mockReturnValueOnce(chain)

      const { setLocalDigestSourceConfig } = await import('../../services/registry')
      await setLocalDigestSourceConfig('library/nginx:latest', 1, true)

      expect(chain.doUpdateSet).toHaveBeenCalledWith({ local_digest_source: 'config', resolution_status: null })
    })

    it('setLocalDigestUnavailable → upsert resolution_status="local_digest_unavailable", cache_stale/stale_retry_count à 0', async () => {
      const { db } = await import('../../db/client')
      const chain = captureUpsert()
      ;(db.insertInto as ReturnType<typeof vi.fn>).mockReturnValueOnce(chain)

      const { setLocalDigestUnavailable } = await import('../../services/registry')
      await setLocalDigestUnavailable('library/postgres:17', 7)

      expect(chain.values).toHaveBeenCalledWith({
        image_name: 'library/postgres:17',
        environment_id: 7,
        cache_stale: 0,
        stale_retry_count: 0,
        resolution_status: 'local_digest_unavailable',
      })
      expect(chain.doUpdateSet).toHaveBeenCalledWith({ resolution_status: 'local_digest_unavailable' })
    })
  })
})
