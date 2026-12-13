import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest'
import request from 'supertest'
import express from 'express'
import type { Request, Response, NextFunction } from 'express'
import type { DiscoveredService, DiscoveredStack } from '../../services/portainer'
import type { OciDigestResult } from '../../services/registryClients/ociClient'
import { createTestServer, type TestServer } from '../helpers/testServer'

// Chemins réels de bout en bout : vraie base SQLite migrée, vrais scanner.ts, registry.ts
// (getRemoteDigest compris), composeResolver.ts, stackView.ts, localBuild.ts, deployQueue.ts et
// route de redéploiement. Seules les frontières réseau sont simulées : l'API Portainer
// (services/portainer.ts) et la requête de manifeste vers les registres (ociClient.ts).
// Les tests D4 de stacks.test.ts simulaient getRemoteDigest et la ligne de cache : ils n'ont jamais
// exercé resolution_status 'local', d'où la régression f83fdce passée inaperçue.

vi.mock('../../config/env', () => ({
  env: {
    DB_PATH: ':memory:',
    SHIPKEEPER_STACK_NAME: 'shipkeeper',
    excludedStacks: [],
    DEFAULT_LANGUAGE: 'fr',
    DEPLOY_TIMEOUT_SECONDS: 1,
    MAX_CONCURRENT_DEPLOYS_PER_ENV: 2,
  },
}))

vi.mock('../../logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn(), debug: vi.fn() },
}))

vi.mock('../../middleware/auth', () => ({
  requireAuth: () => (req: Request, _res: Response, next: NextFunction) => {
    req.user = { id: 'u1', username: 'alice', role: 'operator' }
    next()
  },
}))

vi.mock('../../services/portainer', () => ({
  getEnvironments: vi.fn(),
  getEnvironment: vi.fn(),
  getStacksForEnvironment: vi.fn(),
  getEnvironmentPlatform: vi.fn(),
  getImageInspection: vi.fn(),
  getStackFile: vi.fn(),
  getStackIdentity: vi.fn(),
  redeployStack: vi.fn(async (_stackId: number, _environmentId: number, hooks: { beforePut?: (state: { updateDateBefore: number | null }) => Promise<void> } = {}) => {
    // Comme le vrai : intention validée (beforePut) avant le PUT, puis réponse d'un Portainer synchrone (Status 1).
    await hooks.beforePut?.({ updateDateBefore: null })
    return { updateDateBefore: null, response: { status: 1, deploymentStatus: [] } }
  }),
}))

// Prédicat « hissable » de la route : vraie vue par défaut, simulée hissable là où un test porte sur la garde E021.
vi.mock('../../services/stackView', async importOriginal => {
  const actual = await importOriginal<typeof import('../../services/stackView')>()
  return { ...actual, readStackView: vi.fn(actual.readStackView) }
})

vi.mock('../../services/registryClients/ociClient', () => ({
  getOciManifestDigest: vi.fn(),
}))

// Garde SSRF réelle (hostGuard.ts) pour les hôtes génériques : seule la résolution DNS est simulée,
// vers une IP publique neutre.
vi.mock('node:dns/promises', () => ({
  lookup: vi.fn().mockResolvedValue([{ address: '93.184.216.34', family: 4 }]),
}))

vi.mock('../../services/portainerStatus', () => ({
  getHoistBlocker: vi.fn().mockReturnValue(null),
  getPortainerStatus: vi.fn().mockReturnValue({ status: 'ok', version: '2.39.4', checkedAt: '2026-11-16T00:00:00.000Z' }),
}))

vi.mock('../../services/ntfy', () => ({
  sendScanNotification: vi.fn(),
  sendScanFailedNotification: vi.fn(),
  sendDeployNotification: vi.fn(),
}))

vi.mock('../../services/llm/factory', () => ({
  generateChangelogSummary: vi.fn().mockResolvedValue(null),
}))

import { db, runMigrations } from '../../db/client'
import {
  getEnvironments,
  getEnvironment,
  getStacksForEnvironment,
  getEnvironmentPlatform,
  getImageInspection,
  getStackFile,
  getStackIdentity,
  redeployStack,
} from '../../services/portainer'
import { getOciManifestDigest } from '../../services/registryClients/ociClient'
import { runScan } from '../../services/scanner'
import { buildStacks, countErrorImages } from '../../services/stackView'
import { imageStatus } from '../../../shared/statusPriority'
import { enqueueRedeploy } from '../../services/deployQueue'
import { failedRetryDelayMs, recheckStaleDigests } from '../../services/staleRecheck'
import { jobsRouter } from '../../routes/jobs'
import { logsRouter } from '../../routes/logs'
import { stacksRouter } from '../../routes/stacks'
import { sendScanNotification } from '../../services/ntfy'
import { env } from '../../config/env'

const ENV_ID = 7
const PLATFORM = { architecture: 'amd64', os: 'linux' }

// Registres simulés au niveau du manifeste : repository (sans hôte) → réponse.
let registry: Record<string, Partial<OciDigestResult>> = {}

function ociResult(r: Partial<OciDigestResult>): OciDigestResult {
  return { digest: null, configDigest: null, fetchFailed: false, errorKind: null, ...r }
}

function service(overrides: Partial<DiscoveredService> & Pick<DiscoveredService, 'image' | 'composeService'>): DiscoveredService {
  return {
    // Docker renvoie toujours un Id : l'instantané d'avant le PUT (deploy_job_services) l'exige.
    containerId: `c-${overrides.composeService ?? 'x'}`,
    containerName: `app-${overrides.composeService ?? 'x'}-1`,
    imageId: `sha256:id-${overrides.composeService ?? 'x'}`,
    digest: null,
    state: 'running',
    ...overrides,
  }
}

// composeResolver garde le compose en mémoire par stack : un identifiant neuf par stack de test.
let lastStackId = 1000
function nextStackId(): number {
  return ++lastStackId
}

function stack(id: number, services: DiscoveredService[]): DiscoveredStack {
  return { name: `stack-${id.toString()}`, environmentId: ENV_ID, portainerStackId: id, isManaged: true, gitManaged: false, services }
}

// postgres:17 avec ImageManifestDescriptor et une nouvelle image publiée pour le même tag.
const POSTGRES = service({ image: 'postgres:17', composeService: 'db', digest: 'sha256:pg-old' })

async function scanThenView(stacks: DiscoveredStack[]) {
  vi.mocked(getStacksForEnvironment).mockResolvedValue(stacks)
  await runScan('manual', 'alice', ENV_ID)
  return buildStacks(ENV_ID, stacks, PLATFORM)
}

// Avancer l'horloge plutôt que vieillir une ligne : un verdict 'absent' antérieur au démarrage du
// processus est revérifié (identifiants Docker Hub peut-être changés), ce qui fausserait un test.
// Horloge réelle rétablie après chaque test (afterEach global ci-dessous).
function advanceClock(ms: number) {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(Date.now() + ms)
}

async function cacheRow(imageName: string) {
  return db
    .selectFrom('image_digest_cache')
    .selectAll()
    .where('image_name', '=', imageName)
    .where('environment_id', '=', ENV_ID)
    .executeTakeFirst()
}

beforeAll(async () => {
  await runMigrations()
})

afterEach(() => {
  vi.useRealTimers()
})

beforeEach(async () => {
  vi.clearAllMocks()
  await db.deleteFrom('image_digest_cache').execute()
  await db.deleteFrom('deploy_jobs').execute()
  registry = {
    'library/postgres': { digest: 'sha256:pg-new', configDigest: 'sha256:pg-config-new' },
  }
  const envInfo = { id: ENV_ID, name: 'host-c', status: 1, url: '', stackCount: 1 }
  vi.mocked(getEnvironments).mockResolvedValue([envInfo])
  vi.mocked(getEnvironment).mockResolvedValue(envInfo)
  vi.mocked(getEnvironmentPlatform).mockResolvedValue(PLATFORM)
  // Image construite sur l'hôte : jamais tirée d'un registre, donc aucun RepoDigests.
  vi.mocked(getImageInspection).mockResolvedValue({ repoDigests: [] })
  vi.mocked(getOciManifestDigest).mockImplementation(({ repository }) =>
    Promise.resolve(ociResult(registry[repository] ?? { errorKind: 'not-found' }))
  )
})

describe('V1.2 - images construites localement : détection', () => {
  it('readur (build:, local non résolvable) + postgres:17 en mise à jour → bloqué par l\'image locale, pas par le statut', async () => {
    vi.mocked(getStackFile).mockResolvedValue(`
services:
  readur:
    image: readur:latest
    build: .
  db:
    image: postgres:17
`)
    const [view] = await scanThenView([stack(nextStackId(), [service({ image: 'readur:latest', composeService: 'readur' }), POSTGRES])])

    expect(view?.images.find(i => i.name === 'postgres:17')?.hasUpdate).toBe(true)
    expect(view?.hoistBlocker).toBe('local-build')
    expect(view?.hoistable).toBe(false)
  })

  it.each([
    { policy: 'build', image: 'readur:latest' },
    { policy: 'never', image: 'readur:latest' },
    { policy: 'missing', image: 'readur:2.1' },
    { policy: 'if_not_present', image: 'readur:2.1' },
  ])('build: avec pull_policy $policy ($image) → le pull est sauté, hissable', async ({ policy, image }) => {
    const id = nextStackId()
    vi.mocked(getStackFile).mockResolvedValue(`
services:
  readur:
    image: ${image}
    build: .
    pull_policy: ${policy}
  db:
    image: postgres:17
`)
    const [view] = await scanThenView([stack(id, [service({ image, composeService: 'readur' }), POSTGRES])])

    expect(view?.hoistBlocker).toBeNull()
    expect(view?.hoistable).toBe(true)
  })

  it.each([
    { policy: 'missing', image: 'readur:latest' },
    { policy: 'missing', image: 'readur' },
    { policy: 'always', image: 'readur:2.1' },
    { policy: 'daily', image: 'readur:2.1' },
  ])('build: avec pull_policy $policy ($image) → pull tenté, bloqué', async ({ policy, image }) => {
    const id = nextStackId()
    vi.mocked(getStackFile).mockResolvedValue(`
services:
  readur:
    image: ${image}
    build: .
    pull_policy: ${policy}
  db:
    image: postgres:17
`)
    const [view] = await scanThenView([stack(id, [service({ image, composeService: 'readur' }), POSTGRES])])

    expect(view?.hoistBlocker).toBe('local-build')
  })

  it('build: sans image: → Compose ne tire rien pour ce service, hissable', async () => {
    vi.mocked(getStackFile).mockResolvedValue(`
services:
  tool:
    build: ./tool
  db:
    image: postgres:17
`)
    const [view] = await scanThenView([stack(nextStackId(), [service({ image: 'stack-130-tool', composeService: 'tool' }), POSTGRES])])

    expect(view?.hoistBlocker).toBeNull()
    expect(view?.hoistable).toBe(true)
  })

  it('image sans build: mais absente de tout registre (local confirmé) → même blocage', async () => {
    vi.mocked(getStackFile).mockResolvedValue(`
services:
  app:
    image: homeapp:1.0
  db:
    image: postgres:17
`)
    // Hôte avec ImageManifestDescriptor : le repli D2/D4 ne s'applique pas, 'local' reste écrit.
    const [view] = await scanThenView([
      stack(nextStackId(), [service({ image: 'homeapp:1.0', composeService: 'app', digest: 'sha256:homeapp' }), POSTGRES]),
    ])

    expect((await cacheRow('library/homeapp:1.0'))?.resolution_status).toBe('local')
    expect(view?.hoistBlocker).toBe('local-build')
  })

  it('aucune mise à jour → le compose n\'est pas lu pour l\'affichage', async () => {
    registry['library/postgres'] = { digest: 'sha256:pg-old' }
    vi.mocked(getStackFile).mockResolvedValue('services:\n  db:\n    image: postgres:17\n')

    const [view] = await scanThenView([stack(nextStackId(), [POSTGRES])])

    expect(view?.hoistBlocker).toBeNull()
    expect(getStackFile).not.toHaveBeenCalled()
  })
})

describe('V1.2 - garde E021 avant toute écriture vers Portainer', () => {
  let testServer: TestServer

  beforeEach(async () => {
    const app = express()
    app.use(express.json())
    app.use('/api', jobsRouter)
    testServer = await createTestServer(app)
  })

  afterEach(async () => {
    await testServer.close()
  })

  it('route : 409 E021 sur le compose relu dans Portainer (pas sur le cache), aucun job, aucun PUT', async () => {
    // Compose en cache (lu à l'affichage) sans build: ...
    vi.mocked(getStackFile).mockResolvedValueOnce('services:\n  db:\n    image: postgres:17\n')
    await scanThenView([stack(201, [POSTGRES])])
    // ... puis modifié dans Portainer : la garde relit le fichier.
    vi.mocked(getStackFile).mockResolvedValue('services:\n  app:\n    image: myapp:dev\n    build: .\n  db:\n    image: postgres:17\n')
    vi.mocked(getStackIdentity).mockResolvedValue({ name: 'stack-201', environmentId: ENV_ID })

    const res = await request(testServer.server).post('/api/stacks/201/redeploy').send({})

    expect(res.status).toBe(409)
    expect(res.body).toEqual({ error: 'LOCAL_BUILD', code: 'E021' })
    expect(redeployStack).not.toHaveBeenCalled()
    expect(await db.selectFrom('deploy_jobs').selectAll().execute()).toHaveLength(0)
  })

  it('route : compose illisible → 502 E018, aucun job', async () => {
    vi.mocked(getStackIdentity).mockResolvedValue({ name: 'stack-202', environmentId: ENV_ID })
    vi.mocked(getStackFile).mockRejectedValue(new Error('PORTAINER_HTTP_ERROR_500'))

    const res = await request(testServer.server).post('/api/stacks/202/redeploy').send({})

    expect(res.status).toBe(502)
    expect(res.body).toEqual({ error: 'STACK_READ_FAILED', code: 'E018' })
    expect(await db.selectFrom('deploy_jobs').selectAll().execute()).toHaveLength(0)
  })

  it('route : compose sans image locale → job créé', async () => {
    vi.mocked(getStackIdentity).mockResolvedValue({ name: 'stack-203', environmentId: ENV_ID })
    vi.mocked(getStackFile).mockResolvedValue('services:\n  db:\n    image: postgres:17\n')
    // Garde E021 franchie ; la vue serveur (prédicat « hissable », E029) est simulée avec une mise à jour.
    const { readStackView } = await import('../../services/stackView')
    vi.mocked(readStackView).mockResolvedValueOnce({ hoistable: true, hoistBlocker: null, images: [{ hasUpdate: true }] } as Awaited<ReturnType<typeof readStackView>>)

    const res = await request(testServer.server).post('/api/stacks/203/redeploy').send({})

    expect(res.status).toBe(200)
    // Le job continue en arrière-plan (PUT puis vérification) : attendu jusqu'au bout pour ne pas
    // déborder sur le test suivant. Aucun conteneur relevé avant le PUT (instantané vide) : unknown E009 (§3.4).
    const jobId = (res.body as { jobId: string }).jobId
    await vi.waitFor(async () => {
      const job = await db.selectFrom('deploy_jobs').selectAll().where('id', '=', jobId).executeTakeFirst()
      expect(job).toMatchObject({ status: 'unknown', result_code: 'E009' })
    }, { timeout: 8000, interval: 100 })
    expect(redeployStack).toHaveBeenCalledWith(203, ENV_ID, { beforePut: expect.any(Function) })
  })

  it('processJob : défense en profondeur, compose devenu local entre la route et le démarrage du job', async () => {
    vi.mocked(getStackIdentity).mockResolvedValue({ name: 'stack-204', environmentId: ENV_ID })
    vi.mocked(getStackFile).mockResolvedValue('services:\n  app:\n    image: myapp:dev\n    build: .\n')

    const { jobId } = await enqueueRedeploy(204, 'stack-204', ENV_ID, 'alice')

    await vi.waitFor(async () => {
      const job = await db.selectFrom('deploy_jobs').selectAll().where('id', '=', jobId).executeTakeFirst()
      expect(job?.status).toBe('error')
      expect(job?.error_message).toContain('docs/errors.md#e021')
    })
    expect(redeployStack).not.toHaveBeenCalled()
  })
})

describe('V1.3 - images confirmées locales : « Non surveillée », Docker Hub jamais réinterrogé', () => {
  const READUR = service({ image: 'readur:latest', composeService: 'readur' })

  async function ageRow(imageName: string) {
    await db
      .updateTable('image_digest_cache')
      .set({ checked_at: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString() })
      .where('image_name', '=', imageName)
      .execute()
  }

  function dockerHubCallsFor(repository: string): number {
    return vi.mocked(getOciManifestDigest).mock.calls.filter(([p]) => p.repository === repository).length
  }

  it('hôte sans ImageManifestDescriptor : resolution_status \'local\' n\'est plus écrasé par local_digest_unavailable', async () => {
    const [view] = await scanThenView([stack(nextStackId(), [READUR])])

    expect((await cacheRow('library/readur:latest'))?.resolution_status).toBe('local')
    const readur = view?.images[0]
    expect(readur).toMatchObject({ isUntracked: true, localDigestUnresolved: false, pendingFirstScan: false, hasError: false })
    expect(view?.status).toBe('untracked')
  })

  it('sondage suivant, cache expiré : Docker Hub n\'est pas réinterrogé pour l\'image locale (garantie de juillet)', async () => {
    const stacks = [stack(nextStackId(), [READUR, POSTGRES])]
    await scanThenView(stacks)
    expect(dockerHubCallsFor('library/readur')).toBe(1)
    await ageRow('library/readur:latest')
    await ageRow('library/postgres:17')

    const [view] = await scanThenView(stacks)

    expect(dockerHubCallsFor('library/readur')).toBe(1)
    // Le préfixe library/ reste celui des images officielles : postgres continue d'être comparé.
    expect(dockerHubCallsFor('library/postgres')).toBeGreaterThan(1)
    expect(view?.images.find(i => i.name === 'readur:latest')?.isUntracked).toBe(true)
    expect(view?.status).toBe('update-available')
  })

  it('hôte avec ImageManifestDescriptor : l\'image locale s\'affiche « Non surveillée », plus « À jour »', async () => {
    const [view] = await scanThenView([stack(nextStackId(), [service({ image: 'readur:latest', composeService: 'readur', digest: 'sha256:readur' })])])

    expect((await cacheRow('library/readur:latest'))?.resolution_status).toBe('local')
    expect(view?.images[0]?.isUntracked).toBe(true)
    expect(view?.status).toBe('untracked')
  })

  it('première lecture avant tout sondage (hôte avec IMD) : pas de faux « À jour »', async () => {
    const stacks = [stack(nextStackId(), [service({ image: 'readur:latest', composeService: 'readur', digest: 'sha256:readur' })])]

    const [view] = await buildStacks(ENV_ID, stacks, PLATFORM)

    expect(view?.status).toBe('untracked')
  })

  it('ligne héritée de f83fdce (local_digest_unavailable) : reconfirmée locale au sondage suivant, et le reste', async () => {
    await db.insertInto('image_digest_cache').values({
      image_name: 'library/readur:latest',
      environment_id: ENV_ID,
      resolution_status: 'local_digest_unavailable',
      checked_at: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
      cache_stale: 0,
      stale_retry_count: 0,
    }).execute()
    const stacks = [stack(nextStackId(), [READUR])]

    await scanThenView(stacks)
    await ageRow('library/readur:latest')
    const [view] = await scanThenView(stacks)

    expect((await cacheRow('library/readur:latest'))?.resolution_status).toBe('local')
    expect(dockerHubCallsFor('library/readur')).toBe(1)
    expect(view?.images[0]?.localDigestUnresolved).toBe(false)
  })

  it('image officielle sans IMD et sans configDigest publié : local_digest_unavailable reste écrit (garde D4 intacte)', async () => {
    registry['library/postgres'] = { digest: null, configDigest: null, errorKind: null }

    const [view] = await scanThenView([stack(nextStackId(), [service({ image: 'postgres:17', composeService: 'db' })])])

    expect((await cacheRow('library/postgres:17'))?.resolution_status).toBe('local_digest_unavailable')
    expect(view?.images[0]?.localDigestUnresolved).toBe(true)
  })
})

describe('V1.4 - échecs de registre visibles et revérifiés', () => {
  // immich-server sur host-c (environnement 7) : pas d'ImageManifestDescriptor, repli D2/D4.
  const IMMICH = service({ image: 'ghcr.io/immich-app/immich-server:v3.3.5', composeService: 'immich-server', imageId: 'sha256:immich-config' })
  const IMMICH_KEY = 'ghcr.io/immich-app/immich-server:v3.3.5'

  function ghcrCalls(): number {
    return vi.mocked(getOciManifestDigest).mock.calls.filter(([p]) => p.repository === 'immich-app/immich-server').length
  }

  async function setRow(values: { checked_at?: string; rate_limited_until?: string }) {
    await db.updateTable('image_digest_cache').set(values).where('image_name', '=', IMMICH_KEY).execute()
  }

  const twoHoursAgo = () => new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString()

  it('429 GHCR au tout premier sondage (hôte sans IMD) → « Erreur » avec la cause, plus « Non surveillée »', async () => {
    registry['immich-app/immich-server'] = { fetchFailed: true, errorKind: 'rate-limit' }

    const [view] = await scanThenView([stack(nextStackId(), [IMMICH])])

    const immich = view?.images[0]
    expect(immich).toMatchObject({ hasError: true, fetchError: 'rate-limited' })
    expect(immich?.rateLimitedUntil).not.toBeNull()
    expect(view?.status).toBe('error')
    expect((await cacheRow(IMMICH_KEY))?.last_fetch_error).toBe('rate_limited')
  })

  it('429 GHCR après un succès → derniers digests conservés (pas de null écrit)', async () => {
    registry['immich-app/immich-server'] = { digest: 'sha256:immich-manifest', configDigest: 'sha256:immich-config' }
    const stacks = [stack(nextStackId(), [IMMICH])]
    await scanThenView(stacks)
    await setRow({ checked_at: twoHoursAgo() })
    registry['immich-app/immich-server'] = { fetchFailed: true, errorKind: 'rate-limit' }

    await scanThenView(stacks)

    const row = await cacheRow(IMMICH_KEY)
    expect(row?.remote_config_digest).toBe('sha256:immich-config')
    expect(row?.remote_digest).toBe('sha256:immich-manifest')
  })

  it('cooldown en cours : ni le sondage ni l\'affichage n\'appellent GHCR ; passé, la revérification part d\'elle-même', async () => {
    registry['immich-app/immich-server'] = { fetchFailed: true, errorKind: 'rate-limit' }
    const stacks = [stack(nextStackId(), [IMMICH])]
    await scanThenView(stacks)
    expect(ghcrCalls()).toBe(1)

    await scanThenView(stacks)
    await recheckStaleDigests()
    expect(ghcrCalls()).toBe(1)

    await setRow({ rate_limited_until: new Date(Date.now() - 1000).toISOString() })
    registry['immich-app/immich-server'] = { digest: 'sha256:immich-manifest', configDigest: 'sha256:immich-config-new' }
    await recheckStaleDigests()

    expect(ghcrCalls()).toBe(2)
    const row = await cacheRow(IMMICH_KEY)
    expect(row).toMatchObject({ last_fetch_error: null, rate_limited_until: null, remote_config_digest: 'sha256:immich-config-new' })
    const [view] = await buildStacks(ENV_ID, stacks, PLATFORM)
    expect(view?.images[0]).toMatchObject({ hasError: false, fetchError: null, hasUpdate: true })
  })

  it('échec réseau → « Erreur » ; l\'affichage ne réinterroge pas le registre, le sondage suivant si', async () => {
    registry['immich-app/immich-server'] = { fetchFailed: true, errorKind: 'network-error' }
    const stacks = [stack(nextStackId(), [{ ...IMMICH, digest: 'sha256:immich-manifest-old' }])]

    const [view] = await scanThenView(stacks)
    expect(view?.images[0]).toMatchObject({ hasError: true, fetchError: 'failed' })
    expect(ghcrCalls()).toBe(1)

    registry['immich-app/immich-server'] = { digest: 'sha256:immich-manifest', configDigest: 'sha256:immich-config' }
    const [nextView] = await scanThenView(stacks)

    expect(ghcrCalls()).toBe(2)
    expect(nextView?.images[0]).toMatchObject({ hasError: false, fetchError: null, hasUpdate: true })
  })

  it('ligne orpheline (immich-server:release, plus aucun conteneur) → purgée par le sondage, jamais revérifiée', async () => {
    registry['immich-app/immich-server'] = { digest: 'sha256:immich-manifest', configDigest: 'sha256:immich-config' }
    await db.insertInto('image_digest_cache').values({
      image_name: 'ghcr.io/immich-app/immich-server:release',
      environment_id: ENV_ID,
      cache_stale: 1,
      stale_retry_count: 0,
      last_fetch_error: 'rate_limited',
      rate_limited_until: new Date(Date.now() - 1000).toISOString(),
    }).execute()
    // Même clé dans un autre environnement : hors périmètre de ce sondage.
    await db.insertInto('image_digest_cache').values({
      image_name: 'ghcr.io/immich-app/immich-server:release', environment_id: 8, cache_stale: 0, stale_retry_count: 0,
    }).execute()

    await scanThenView([stack(nextStackId(), [IMMICH])])

    expect(await cacheRow('ghcr.io/immich-app/immich-server:release')).toBeUndefined()
    expect(await cacheRow(IMMICH_KEY)).toBeDefined()
    const otherEnv = await db.selectFrom('image_digest_cache').selectAll().where('environment_id', '=', 8).execute()
    expect(otherEnv).toHaveLength(1)

    vi.mocked(getOciManifestDigest).mockClear()
    await recheckStaleDigests()
    expect(vi.mocked(getOciManifestDigest).mock.calls.filter(([p]) => p.tag === 'release')).toHaveLength(0)
  })

  // Depuis 2026-11-08, un échec Portainer lève StacksReadError : une liste lue et vide veut dire
  // « aucune stack », ses lignes sont orphelines. Le cas « échec → aucune purge » : bloc E022 plus bas.
  it('liste de conteneurs lue et vide (plus aucune stack) → lignes de l\'environnement purgées', async () => {
    await db.insertInto('image_digest_cache').values({
      image_name: IMMICH_KEY, environment_id: ENV_ID, cache_stale: 0, stale_retry_count: 0,
    }).execute()

    await scanThenView([])

    expect(await cacheRow(IMMICH_KEY)).toBeUndefined()
  })
})

// Revue V1 : « Erreur » passe devant tout dans le badge agrégé. Un 429 avec une donnée précédente
// valide garde le statut calculé (la comparaison sur le dernier digest connu reste valable), daté de
// cette donnée ; sans aucune donnée exploitable, « Erreur » avec la cause. Même règle pour tous les
// registres et les deux chemins de comparaison (manifeste, repli D2/D4).
describe('V1.4 - limite de débit : « Erreur » seulement sans donnée exploitable', () => {
  const CASES = [
    {
      title: 'Docker Hub (postgres:17, avec IMD)',
      svc: POSTGRES,
      key: 'library/postgres:17',
      repo: 'library/postgres',
      answer: { digest: 'sha256:pg-new', configDigest: 'sha256:pg-config-new' },
    },
    {
      title: 'GHCR (immich-server, avec IMD)',
      svc: service({ image: 'ghcr.io/immich-app/immich-server:v3.3.5', composeService: 'immich-server', digest: 'sha256:immich-manifest-old' }),
      key: 'ghcr.io/immich-app/immich-server:v3.3.5',
      repo: 'immich-app/immich-server',
      answer: { digest: 'sha256:immich-manifest', configDigest: 'sha256:immich-config-new' },
    },
    {
      title: 'GHCR (immich-server, sans IMD - repli D2/D4)',
      svc: service({ image: 'ghcr.io/immich-app/immich-server:v3.3.5', composeService: 'immich-server', imageId: 'sha256:immich-config' }),
      key: 'ghcr.io/immich-app/immich-server:v3.3.5',
      repo: 'immich-app/immich-server',
      answer: { digest: 'sha256:immich-manifest', configDigest: 'sha256:immich-config-new' },
    },
  ]

  it.each(CASES)('$title : 429 avec une donnée précédente valide → « Mise à jour » conservé, daté de cette donnée', async ({ svc, key, repo, answer }) => {
    registry[repo] = answer
    const stacks = [stack(nextStackId(), [svc])]
    const [before] = await scanThenView(stacks)
    expect(before?.status).toBe('update-available')
    const lastValid = (await cacheRow(key))?.remote_checked_at
    expect(lastValid).toEqual(expect.any(String))
    await db.updateTable('image_digest_cache')
      .set({ checked_at: new Date(Date.now() - 7 * 60 * 60 * 1000).toISOString() })
      .where('image_name', '=', key)
      .execute()
    registry[repo] = { fetchFailed: true, errorKind: 'rate-limit' }
    const expected = { hasError: false, hasUpdate: true, isUntracked: false, fetchError: 'rate-limited', lastValidDataAt: lastValid }

    // L'affichage prend lui-même le 429 (avec IMD ; le repli D2/D4 n'interroge pas le registre).
    const [hit] = await buildStacks(ENV_ID, stacks, PLATFORM)
    expect(hit?.status).toBe('update-available')
    if (svc.digest !== null) expect(hit?.images[0]).toMatchObject(expected)

    // Le sondage prend le 429, l'affichage relit pendant le cooldown.
    const [view] = await scanThenView(stacks)

    expect(view?.status).toBe('update-available')
    expect(view?.images[0]).toMatchObject(expected)
    expect(await cacheRow(key)).toMatchObject({ last_fetch_error: 'rate_limited', remote_checked_at: lastValid })
  })

  it.each(CASES)('$title : 429 sur une ligne vide → « Erreur » avec la cause', async ({ svc, key, repo }) => {
    registry[repo] = { fetchFailed: true, errorKind: 'rate-limit' }

    const [view] = await scanThenView([stack(nextStackId(), [svc])])

    expect(view?.status).toBe('error')
    expect(view?.images[0]).toMatchObject({ hasError: true, hasUpdate: false, fetchError: 'rate-limited', lastValidDataAt: null })
    expect(await cacheRow(key)).toMatchObject({ last_fetch_error: 'rate_limited', remote_digest: null, remote_config_digest: null })
  })
})

describe('V1.5 - un seul format de ligne de cache', () => {
  // Forme d'une ligne : quelles colonnes sont renseignées, et la provenance du digest local.
  async function shape(imageName: string) {
    const row = await cacheRow(imageName)
    if (!row) throw new Error(`no row for ${imageName}`)
    const filled = (v: unknown) => v !== null && v !== undefined
    return {
      local_digest: filled(row.local_digest),
      local_digest_source: row.local_digest_source,
      remote_digest: filled(row.remote_digest),
      remote_config_digest: filled(row.remote_config_digest),
      checked_at: filled(row.checked_at),
      cache_stale: row.cache_stale,
      stale_retry_count: row.stale_retry_count,
      last_fetch_error: row.last_fetch_error,
      resolution_status: row.resolution_status,
    }
  }

  async function markStale(imageName: string) {
    await db.updateTable('image_digest_cache')
      .set({ cache_stale: 1, local_digest: null, local_digest_source: null })
      .where('image_name', '=', imageName)
      .execute()
  }

  beforeEach(() => {
    registry['immich-app/immich-server'] = { digest: 'sha256:immich-manifest', configDigest: 'sha256:immich-config' }
  })

  it('hôte sans IMD (environnement 7) : immich-server revérifié en arrière-plan = postgres sondé', async () => {
    const immich = service({ image: 'ghcr.io/immich-app/immich-server:v3.3.5', composeService: 'immich-server' })
    const pg = service({ image: 'postgres:17', composeService: 'db' })
    const stacks = [stack(nextStackId(), [immich, pg])]
    await scanThenView(stacks)
    // Ligne remise en revérification (ex. après un délai de vérification post-déploiement dépassé).
    await markStale('ghcr.io/immich-app/immich-server:v3.3.5')

    await recheckStaleDigests()

    const recheckShape = await shape('ghcr.io/immich-app/immich-server:v3.3.5')
    expect(recheckShape).toEqual(await shape('library/postgres:17'))
    expect(recheckShape.local_digest_source).toBe('config')
  })

  it('hôte avec IMD : sondage, revérification et vérification post-déploiement écrivent la même forme', async () => {
    const id = nextStackId()
    const name = `stack-${id.toString()}`
    const pg = service({ image: 'postgres:17', composeService: 'db', digest: 'sha256:pg-old' })
    const redis = service({ image: 'redis:7', composeService: 'cache', digest: 'sha256:redis-old' })
    const web = service({ image: 'nginx:1.27', composeService: 'web', digest: 'sha256:web-old' })
    registry['library/redis'] = { digest: 'sha256:redis-new', configDigest: 'sha256:redis-config' }
    registry['library/nginx'] = { digest: 'sha256:web-new', configDigest: 'sha256:web-config' }
    const before = [stack(id, [pg, redis, web])]
    await scanThenView(before)
    await markStale('library/redis:7')
    await recheckStaleDigests()
    // Capturées avant le hissage, pour comparer la forme écrite par chaque chemin.
    const scanned = await shape('library/postgres:17')
    const rechecked = await shape('library/redis:7')

    // Hissage : les trois services ont une mise à jour connue (registre simulé) et sont recréés sur leur nouvelle
    // image (nouvel Id, ImageID = remote_config_digest) ; la phase verifying le confirme (deux relevés running à
    // 10 s d'écart, D1), puis la ligne de cache de chacun est réécrite.
    vi.mocked(getStackIdentity).mockResolvedValue({ name, environmentId: ENV_ID })
    vi.mocked(getStackFile).mockResolvedValue('services:\n  web:\n    image: nginx:1.27\n')
    await markStale('library/nginx:1.27')
    vi.mocked(getStacksForEnvironment)
      .mockResolvedValueOnce(before)
      .mockResolvedValue([stack(id, [
        { ...pg, containerId: 'c-db-new', imageId: 'sha256:pg-config-new', digest: 'sha256:pg-new' },
        { ...redis, containerId: 'c-cache-new', imageId: 'sha256:redis-config', digest: 'sha256:redis-new' },
        { ...web, containerId: 'c-web-new', imageId: 'sha256:web-config', digest: 'sha256:web-new' },
      ])])
    const mutableEnv = env as { DEPLOY_TIMEOUT_SECONDS: number }
    mutableEnv.DEPLOY_TIMEOUT_SECONDS = 180
    // Horloge simulée, avancée seconde par seconde : les 10 s de confirmation ne coûtent rien.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    try {
      const { jobId } = await enqueueRedeploy(id, name, ENV_ID, 'alice')
      let status: string | undefined
      for (let second = 0; second < 60 && status !== 'success'; second++) {
        await vi.advanceTimersByTimeAsync(1000)
        status = (await db.selectFrom('deploy_jobs').select('status').where('id', '=', jobId).executeTakeFirst())?.status
      }
      expect(status).toBe('success')
      await vi.waitFor(async () => {
        expect((await cacheRow('library/nginx:1.27'))?.local_digest).toBe('sha256:web-new')
      }, { timeout: 8000, interval: 100 })
    } finally {
      vi.useRealTimers()
      mutableEnv.DEPLOY_TIMEOUT_SECONDS = 1
    }

    expect(scanned.local_digest_source).toBe('manifest')
    expect(rechecked).toEqual(scanned)
    expect(await shape('library/nginx:1.27')).toEqual(scanned)
    expect((await cacheRow('library/nginx:1.27'))?.local_digest).toBe('sha256:web-new')
  }, 15000)
})

// shipkeeper:test sur host-a (2026-11-08) : image chargée par `docker load` sur un hôte avec
// containerd image store. Docker Hub répond jeton 200 puis manifeste 401 insufficient_scope
// (ociClient : 'access-denied'), et RepoDigests n'est pas vide - il porte le digest local
// lui-même. La confirmation 'local' échouait et l'échec était rangé en 'failed' : « Erreur -
// Registre injoignable ». La réponse du registre suffit désormais.
describe('V1.7 - image absente du registre ou privée : « Non surveillée », pas une panne', () => {
  const LOCAL_ID = 'sha256:8b20212278bedac99d949133f624254b0b9a561af382f2fdefee1a76a94a0e86'
  const SHIPKEEPER_TEST = service({ image: 'shipkeeper:test', composeService: 'shipkeeper', imageId: LOCAL_ID, digest: LOCAL_ID })
  const KEY = 'library/shipkeeper:test'

  function callsFor(repository: string): number {
    return vi.mocked(getOciManifestDigest).mock.calls.filter(([p]) => p.repository === repository).length
  }

  beforeEach(() => {
    registry['library/shipkeeper'] = { errorKind: 'access-denied' }
    vi.mocked(getImageInspection).mockResolvedValue({ repoDigests: [`shipkeeper@${LOCAL_ID}`] })
  })

  afterEach(() => {
    const mutableEnv = env as { DOCKERHUB_USERNAME?: string; DOCKERHUB_TOKEN?: string }
    delete mutableEnv.DOCKERHUB_USERNAME
    delete mutableEnv.DOCKERHUB_TOKEN
  })

  it('containerd (RepoDigests = digest local), ligne de production marquée \'failed\' → « Non surveillée », indication, marqueur effacé', async () => {
    // Ligne relevée en production avant le correctif.
    await db.insertInto('image_digest_cache').values({
      image_name: KEY, environment_id: ENV_ID, local_digest: LOCAL_ID, local_digest_source: 'manifest',
      checked_at: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(), cache_stale: 0, stale_retry_count: 0, last_fetch_error: 'failed',
    }).execute()

    const [view] = await scanThenView([stack(nextStackId(), [SHIPKEEPER_TEST])])

    expect(view?.status).toBe('untracked')
    expect(view?.images[0]).toMatchObject({ isUntracked: true, hasError: false, fetchError: null, untrackedReason: 'absent' })
    expect(await cacheRow(KEY)).toMatchObject({ resolution_status: 'absent', last_fetch_error: null })
  })

  it('sondages suivants, cache expiré : Docker Hub n\'est plus redemandé au-delà de la confirmation', async () => {
    const stacks = [stack(nextStackId(), [SHIPKEEPER_TEST])]
    await scanThenView(stacks)
    expect(callsFor('library/shipkeeper')).toBe(1)
    advanceClock(2 * 60 * 60 * 1000)

    const [view] = await scanThenView(stacks)
    await recheckStaleDigests()

    expect(callsFor('library/shipkeeper')).toBe(1)
    expect(view?.images[0]).toMatchObject({ isUntracked: true, hasError: false, untrackedReason: 'absent' })
  })

  it.each([
    { title: 'GHCR, jeton anonyme 403 DENIED', svc: service({ image: 'ghcr.io/myorg/private-app:1.0', composeService: 'app', digest: 'sha256:app' }), repo: 'myorg/private-app', key: 'ghcr.io/myorg/private-app:1.0', errorKind: 'access-denied' as const },
    { title: 'Docker Hub namespacé, tag inexistant (404)', svc: service({ image: 'myuser/app:9.9', composeService: 'app', digest: 'sha256:app' }), repo: 'myuser/app', key: 'myuser/app:9.9', errorKind: 'not-found' as const },
  ])('$title → « Non surveillée » avec l\'indication', async ({ svc, repo, key, errorKind }) => {
    registry[repo] = { errorKind }

    const [view] = await scanThenView([stack(nextStackId(), [svc])])

    expect(view?.images[0]).toMatchObject({ isUntracked: true, hasError: false, untrackedReason: 'absent' })
    expect((await cacheRow(key))?.resolution_status).toBe('absent')
  })

  it('readur (overlay2, RepoDigests vide) reste confirmée locale, inchangé', async () => {
    registry['library/readur'] = { errorKind: 'access-denied' }
    vi.mocked(getImageInspection).mockResolvedValue({ repoDigests: [] })

    await scanThenView([stack(nextStackId(), [service({ image: 'readur:latest', composeService: 'readur' })])])

    expect((await cacheRow('library/readur:latest'))?.resolution_status).toBe('local')
  })

  it('identifiants Docker Hub configurés : l\'image privée lisible avec eux reste comparée (« Mise à jour »)', async () => {
    Object.assign(env, { DOCKERHUB_USERNAME: 'myuser', DOCKERHUB_TOKEN: 'token-value' })
    vi.mocked(getOciManifestDigest).mockImplementation(({ repository, tokenCredentials }) =>
      Promise.resolve(ociResult(
        repository === 'myuser/private-app' && tokenCredentials?.username === 'myuser'
          ? { digest: 'sha256:private-new', configDigest: 'sha256:private-cfg' }
          : { errorKind: 'access-denied' }
      ))
    )

    const [view] = await scanThenView([stack(nextStackId(), [service({ image: 'myuser/private-app:1.0', composeService: 'app', digest: 'sha256:private-old' })])])

    expect(view?.status).toBe('update-available')
    expect(view?.images[0]).toMatchObject({ hasUpdate: true, untrackedReason: null, hasError: false })
    expect((await cacheRow('myuser/private-app:1.0'))?.resolution_status).toBeNull()
  })

  it('identifiants Docker Hub rejetés (auth-failed) → « Erreur » « Accès refusé », pas « Non surveillée »', async () => {
    Object.assign(env, { DOCKERHUB_USERNAME: 'myuser', DOCKERHUB_TOKEN: 'wrong' })
    registry['myuser/private-app'] = { fetchFailed: true, errorKind: 'auth-failed' }

    const [view] = await scanThenView([stack(nextStackId(), [service({ image: 'myuser/private-app:1.0', composeService: 'app', digest: 'sha256:private-old' })])])

    expect(view?.status).toBe('error')
    expect(view?.images[0]).toMatchObject({ hasError: true, fetchError: 'registry', untrackedReason: null })
  })

  it('image publiée depuis (verdict expiré puis succès) → verdict effacé, comparée à nouveau', async () => {
    const svc = service({ image: 'myuser/app:2.0', composeService: 'app', digest: 'sha256:app-old' })
    const stacks = [stack(nextStackId(), [svc])]
    registry['myuser/app'] = { errorKind: 'not-found' }
    await scanThenView(stacks)
    advanceClock(8 * 24 * 60 * 60 * 1000)
    registry['myuser/app'] = { digest: 'sha256:app-new', configDigest: 'sha256:app-cfg' }

    const [view] = await scanThenView(stacks)

    expect((await cacheRow('myuser/app:2.0'))?.resolution_status).toBeNull()
    expect(view?.images[0]).toMatchObject({ hasUpdate: true, untrackedReason: null, isUntracked: false })
  })
})

// Même règle que le 429 pour toute panne passagère : avec un digest précédent valide, le statut
// calculé est conservé et la panne indiquée, datée ; sans donnée, « Erreur ». Un refus définitif
// ('registry') reste « Erreur ». Revérifié par le cron staleRecheck, espacement progressif borné.
describe('V1.8 - pannes passagères avec une donnée précédente valide', () => {
  const PATHS = [
    { title: 'Docker Hub (postgres:17, avec IMD)', svc: POSTGRES, key: 'library/postgres:17', repo: 'library/postgres', answer: { digest: 'sha256:pg-new', configDigest: 'sha256:pg-config-new' } },
    {
      title: 'GHCR (immich-server, sans IMD - repli D2/D4)',
      svc: service({ image: 'ghcr.io/immich-app/immich-server:v3.3.5', composeService: 'immich-server', imageId: 'sha256:immich-config' }),
      key: 'ghcr.io/immich-app/immich-server:v3.3.5',
      repo: 'immich-app/immich-server',
      answer: { digest: 'sha256:immich-manifest', configDigest: 'sha256:immich-config-new' },
    },
  ]

  async function succeedThenFail(path: (typeof PATHS)[number], failure: Partial<OciDigestResult>) {
    registry[path.repo] = path.answer
    const stacks = [stack(nextStackId(), [path.svc])]
    await scanThenView(stacks)
    const lastValid = (await cacheRow(path.key))?.remote_checked_at
    advanceClock(2 * 60 * 60 * 1000)
    registry[path.repo] = failure
    const [view] = await scanThenView(stacks)
    return { view, lastValid }
  }

  it.each(PATHS)('$title : registre injoignable avec une donnée valide → « Mise à jour » conservé, daté', async path => {
    const { view, lastValid } = await succeedThenFail(path, { fetchFailed: true, errorKind: 'network-error' })

    expect(view?.status).toBe('update-available')
    expect(view?.images[0]).toMatchObject({ hasError: false, hasUpdate: true, fetchError: 'failed', lastValidDataAt: lastValid })
  })

  it.each(PATHS)('$title : registre injoignable sur une ligne vide → « Erreur »', async path => {
    registry[path.repo] = { fetchFailed: true, errorKind: 'network-error' }

    const [view] = await scanThenView([stack(nextStackId(), [path.svc])])

    expect(view?.status).toBe('error')
    expect(view?.images[0]).toMatchObject({ hasError: true, fetchError: 'failed', lastValidDataAt: null })
  })

  it.each(PATHS)('$title : refus définitif (registry) même avec une donnée valide → « Erreur »', async path => {
    const { view } = await succeedThenFail(path, { fetchFailed: true, errorKind: 'auth-failed' })

    expect(view?.status).toBe('error')
    expect(view?.images[0]).toMatchObject({ hasError: true, fetchError: 'registry' })
  })

  it('revérifié par le cron : 5 min après le 1er échec, 10 min après le 2e, puis succès → marqueur effacé', async () => {
    const path = PATHS[0]
    registry[path.repo] = { fetchFailed: true, errorKind: 'network-error' }
    const stacks = [stack(nextStackId(), [path.svc])]
    await scanThenView(stacks)
    vi.mocked(getStacksForEnvironment).mockResolvedValue(stacks)
    const calls = () => vi.mocked(getOciManifestDigest).mock.calls.filter(([p]) => p.repository === path.repo).length
    expect(calls()).toBe(1)
    expect((await cacheRow(path.key))?.fetch_failure_count).toBe(1)

    await recheckStaleDigests()
    expect(calls()).toBe(1)

    advanceClock(5 * 60 * 1000)
    await recheckStaleDigests()
    expect(calls()).toBe(2)
    expect((await cacheRow(path.key))?.fetch_failure_count).toBe(2)

    advanceClock(5 * 60 * 1000)
    await recheckStaleDigests()
    expect(calls()).toBe(2)

    registry[path.repo] = path.answer
    advanceClock(5 * 60 * 1000)
    await recheckStaleDigests()
    expect(calls()).toBe(3)
    expect(await cacheRow(path.key)).toMatchObject({ last_fetch_error: null, fetch_failure_count: 0 })
  })

  it.each([
    { failures: 1, minutes: 5 },
    { failures: 2, minutes: 10 },
    { failures: 3, minutes: 20 },
    { failures: 7, minutes: 320 },
    { failures: 8, minutes: 360 },
    { failures: 500, minutes: 360 },
  ])('espacement après $failures échec(s) : $minutes min (borné à 6 h)', ({ failures, minutes }) => {
    expect(failedRetryDelayMs(failures)).toBe(minutes * 60 * 1000)
  })
})

// Cas réel du 2026-11-08 : trois sondages à errors: 0 alors que shipkeeper (host-a) et n8n
// (host-b, 429 sans donnée) s'affichaient « Erreur ». Le compteur se lit sur la vraie table.
describe('V1.9 - scan_history.errors compte les images affichées « Erreur »', () => {
  async function lastScanErrors(): Promise<number | undefined> {
    const row = await db.selectFrom('scan_history').select('errors').orderBy('id', 'desc').executeTakeFirst()
    return row?.errors
  }

  it('429 sans donnée, refus définitif, panne passagère avec donnée, à jour → errors = 2, égal à l\'écran', async () => {
    registry['n8nio/n8n'] = { fetchFailed: true, errorKind: 'rate-limit' }
    registry['myorg/denied'] = { fetchFailed: true, errorKind: 'auth-failed' }
    registry['immich-app/immich-server'] = { digest: 'sha256:immich-manifest', configDigest: 'sha256:immich-config' }
    const immich = service({ image: 'ghcr.io/immich-app/immich-server:v3.3.5', composeService: 'immich-server', digest: 'sha256:immich-manifest' })
    const stacks = [
      stack(nextStackId(), [service({ image: 'ghcr.io/n8nio/n8n:latest', composeService: 'n8n', digest: 'sha256:n8n' })]),
      stack(nextStackId(), [service({ image: 'ghcr.io/myorg/denied:1.0', composeService: 'denied', digest: 'sha256:denied' })]),
      stack(nextStackId(), [immich, POSTGRES]),
    ]
    await scanThenView(stacks)
    // Puis le registre d'immich tombe : la donnée précédente reste valide, pas d'« Erreur ».
    await db.updateTable('image_digest_cache')
      .set({ checked_at: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString() })
      .where('image_name', '=', 'ghcr.io/immich-app/immich-server:v3.3.5')
      .execute()
    registry['immich-app/immich-server'] = { fetchFailed: true, errorKind: 'network-error' }

    const view = await scanThenView(stacks)

    const shownAsError = view.flatMap(s => s.images).filter(img => imageStatus(img) === 'error').map(img => img.name)
    expect(shownAsError).toEqual(['ghcr.io/n8nio/n8n:latest', 'ghcr.io/myorg/denied:1.0'])
    expect(await lastScanErrors()).toBe(2)
    expect(countErrorImages(view)).toBe(2)
  })

  it('aucune image en « Erreur » → errors = 0', async () => {
    await scanThenView([stack(nextStackId(), [POSTGRES])])

    expect(await lastScanErrors()).toBe(0)
  })
})

describe('V1.10 - image absente du registre ou privée : ne bloque pas HISSER', () => {
  it('shipkeeper:test absente + postgres:17 en mise à jour → hissable, aucun blocage', async () => {
    const LOCAL_ID = 'sha256:8b20212278bedac99d949133f624254b0b9a561af382f2fdefee1a76a94a0e86'
    registry['library/shipkeeper'] = { errorKind: 'access-denied' }
    vi.mocked(getImageInspection).mockResolvedValue({ repoDigests: [`shipkeeper@${LOCAL_ID}`] })
    const id = nextStackId()
    vi.mocked(getStackFile).mockResolvedValue('services:\n  shipkeeper:\n    image: shipkeeper:test\n  db:\n    image: postgres:17\n')
    const absent = service({ image: 'shipkeeper:test', composeService: 'shipkeeper', imageId: LOCAL_ID, digest: LOCAL_ID })

    const [view] = await scanThenView([stack(id, [absent, POSTGRES])])

    expect(view?.images.find(i => i.name === 'shipkeeper:test')).toMatchObject({ untrackedReason: 'absent', isUntracked: true })
    expect(view).toMatchObject({ hoistable: true, hoistBlocker: null })
  })
})

describe('V1.12 - « Non surveillée » avec sa raison : construite localement ou absente du registre', () => {
  it.each([
    { title: 'readur-local:built', image: 'readur-local:built', repo: 'library/readur-local', key: 'library/readur-local:built' },
    { title: 'demo-site-portal:latest', image: 'demo-site-portal:latest', repo: 'library/demo-site-portal', key: 'library/demo-site-portal:latest' },
  ])('$title (RepoDigests vide) → untrackedReason local, au sondage comme aux affichages suivants', async ({ image, repo, key }) => {
    registry[repo] = { errorKind: 'access-denied' }
    vi.mocked(getImageInspection).mockResolvedValue({ repoDigests: [] })
    const stacks = [stack(nextStackId(), [service({ image, composeService: 'app', digest: 'sha256:local-built' })])]

    const [view] = await scanThenView(stacks)
    const [again] = await buildStacks(ENV_ID, stacks, PLATFORM)

    expect((await cacheRow(key))?.resolution_status).toBe('local')
    for (const v of [view, again]) {
      expect(v?.status).toBe('untracked')
      expect(v?.images[0]).toMatchObject({ isUntracked: true, untrackedReason: 'local', hasError: false })
    }
  })

  it('shipkeeper:test (containerd, RepoDigests = digest local) → untrackedReason absent, pas local', async () => {
    const LOCAL_ID = 'sha256:8b20212278bedac99d949133f624254b0b9a561af382f2fdefee1a76a94a0e86'
    registry['library/shipkeeper'] = { errorKind: 'access-denied' }
    vi.mocked(getImageInspection).mockResolvedValue({ repoDigests: [`shipkeeper@${LOCAL_ID}`] })

    const [view] = await scanThenView([stack(nextStackId(), [service({ image: 'shipkeeper:test', composeService: 'shipkeeper', imageId: LOCAL_ID, digest: LOCAL_ID })])])

    expect(view?.images[0]).toMatchObject({ isUntracked: true, untrackedReason: 'absent' })
  })
})

// Garantie : un « 0 mise à jour » ne masque jamais un environnement illisible. Avant 2026-11-08,
// un échec Portainer sur la liste des conteneurs renvoyait [] : sondage « success, 0 stack »,
// notification « tout est à jour », et la purge n'était évitée que par la garde « liste vide ».
describe('E022 - liste des conteneurs illisible dans Portainer', () => {
  let testServer: TestServer

  beforeEach(async () => {
    const app = express()
    app.use('/api', logsRouter)
    testServer = await createTestServer(app)
    await db.deleteFrom('scan_history').execute()
  })

  afterEach(async () => {
    vi.unstubAllGlobals()
    await testServer.close()
  })

  it('Portainer injoignable sur la liste des conteneurs : sondage « error » dans les Logs, notification « non sondé », aucune ligne purgée', async () => {
    await db.insertInto('image_digest_cache').values({
      image_name: 'library/postgres:17', environment_id: ENV_ID, remote_digest: 'sha256:pg-new', cache_stale: 0, stale_retry_count: 0,
    }).execute()
    // Vrai getStacksForEnvironment (portainer.ts), seule la requête HTTP vers Portainer échoue.
    const actual = await vi.importActual<typeof import('../../services/portainer')>('../../services/portainer')
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('fetch failed')))
    vi.mocked(getStacksForEnvironment).mockImplementation(actual.getStacksForEnvironment)

    const result = await runScan('manual', 'alice', ENV_ID)

    expect(result.scanned).toBe(0)
    const res = await request(testServer.server).get('/api/logs?type=scan')
    expect((res.body as { status: string; details: { envs_offline: number } }[])[0]).toMatchObject({ status: 'error', details: { envs_offline: 1 } })
    expect(vi.mocked(sendScanNotification)).toHaveBeenCalledWith(expect.objectContaining({
      environments: [expect.objectContaining({ name: 'host-c', status: 'unreachable' })],
    }))
    expect(await cacheRow('library/postgres:17')).toBeDefined()
  })
})

// Une entrée à revérifier après hissage (cache_stale) tombée sous un délai d'attente 429 attend la
// fin du délai, comme le sondage et l'affichage : avant, le cron forçait l'appel (forceRefresh) toutes
// les 5 min, recevait un nouveau 429 et consommait son budget de tentatives.
describe('revérification post-hissage sous délai d\'attente 429', () => {
  const KEY = 'library/postgres:17'

  async function staleUnderCooldown(rateLimitedUntil: string) {
    await db.insertInto('image_digest_cache').values({
      image_name: KEY, environment_id: ENV_ID, local_digest: 'sha256:pg-old', remote_digest: 'sha256:pg-old',
      cache_stale: 1, stale_retry_count: 2, last_fetch_error: 'rate_limited', rate_limited_until: rateLimitedUntil,
    }).execute()
    vi.mocked(getStacksForEnvironment).mockResolvedValue([stack(nextStackId(), [POSTGRES])])
  }

  const dockerHubCalls = () => vi.mocked(getOciManifestDigest).mock.calls.filter(([p]) => p.repository === 'library/postgres').length

  it('délai en cours → aucun appel au registre, budget de tentatives intact', async () => {
    await staleUnderCooldown(new Date(Date.now() + 60 * 60 * 1000).toISOString())

    await recheckStaleDigests()

    expect(dockerHubCalls()).toBe(0)
    expect(await cacheRow(KEY)).toMatchObject({ cache_stale: 1, stale_retry_count: 2 })
  })

  it('délai écoulé → revérifiée au passage suivant du cron', async () => {
    await staleUnderCooldown(new Date(Date.now() - 1000).toISOString())

    await recheckStaleDigests()

    expect(dockerHubCalls()).toBe(1)
    expect(await cacheRow(KEY)).toMatchObject({ cache_stale: 0, stale_retry_count: 0, last_fetch_error: null })
  })
})

describe('Q1 - HEAD d\'abord : empreinte du tag conservée et comparée, sur les deux chemins de comparaison', () => {
  // Registre simulé : renvoie les empreintes connues quand l'empreinte du tag n'a pas changé (ce que
  // fait ociClient.ts après un HEAD), sinon une résolution complète.
  function headAwareRegistry(published: Record<string, { tagDigest: string; digest: string; configDigest: string }>) {
    vi.mocked(getOciManifestDigest).mockImplementation(({ repository, known }) => {
      const current = published[repository]
      if (!current) return Promise.resolve(ociResult({ errorKind: 'not-found' }))
      if (known?.tagDigest === current.tagDigest) {
        return Promise.resolve(ociResult({ digest: known.digest, configDigest: known.configDigest, tagDigest: known.tagDigest }))
      }
      return Promise.resolve(ociResult(current))
    })
  }

  const knownArgs = (repository: string) =>
    vi.mocked(getOciManifestDigest).mock.calls.filter(([p]) => p.repository === repository).map(([p]) => p.known)

  it('chemin manifeste : 1er sondage sans empreinte connue, puis empreintes du dernier succès passées au registre', async () => {
    headAwareRegistry({ 'library/postgres': { tagDigest: 'sha256:pg-index', digest: 'sha256:pg-new', configDigest: 'sha256:pg-config-new' } })
    const stacks = [stack(nextStackId(), [POSTGRES])]

    await scanThenView(stacks)
    expect(await cacheRow('library/postgres:17')).toMatchObject({ remote_tag_digest: 'sha256:pg-index', remote_digest: 'sha256:pg-new' })

    advanceClock(60 * 60 * 1000 + 1)
    const [view] = await scanThenView(stacks)

    expect(knownArgs('library/postgres')).toEqual([
      undefined,
      { tagDigest: 'sha256:pg-index', digest: 'sha256:pg-new', configDigest: 'sha256:pg-config-new' },
    ])
    expect(imageStatus(view.images[0])).toBe('update-available')
    // Image Docker Hub sous son propre nom : aucune mention « Vérifié via Docker Hub ».
    expect(view.images[0].verifiedVia).toBeNull()
  })

  it('repli D2/D4 (sans ImageManifestDescriptor) : config digest en cache réutilisé quand le tag n\'a pas changé', async () => {
    const redis = service({ image: 'redis:7', composeService: 'cache', imageId: 'sha256:redis-config-old' })
    headAwareRegistry({ 'library/redis': { tagDigest: 'sha256:redis-index', digest: 'sha256:redis-platform', configDigest: 'sha256:redis-config-new' } })
    const stacks = [stack(nextStackId(), [redis])]

    await scanThenView(stacks)
    advanceClock(60 * 60 * 1000 + 1)
    const [view] = await scanThenView(stacks)

    expect(knownArgs('library/redis')[1]).toEqual({ tagDigest: 'sha256:redis-index', digest: 'sha256:redis-platform', configDigest: 'sha256:redis-config-new' })
    expect(await cacheRow('library/redis:7')).toMatchObject({ local_digest_source: 'config', remote_config_digest: 'sha256:redis-config-new' })
    expect(imageStatus(view.images[0])).toBe('update-available')
  })

  it('HEAD identique après des échecs → réponse valide : remote_checked_at avancé, fetch_failure_count remis à 0, échec effacé', async () => {
    headAwareRegistry({ 'library/postgres': { tagDigest: 'sha256:pg-index', digest: 'sha256:pg-new', configDigest: 'sha256:pg-config-new' } })
    const stacks = [stack(nextStackId(), [POSTGRES])]
    await scanThenView(stacks)
    const firstValid = (await cacheRow('library/postgres:17'))?.remote_checked_at
    // Trois échecs passagers depuis (registre injoignable), données précédentes conservées.
    await db.updateTable('image_digest_cache')
      .set({ last_fetch_error: 'failed', fetch_failure_count: 3 })
      .where('image_name', '=', 'library/postgres:17').execute()

    advanceClock(10 * 60 * 1000)
    const [view] = await scanThenView(stacks)

    // Le sondage a bien redemandé l'image avec les empreintes connues (chemin HEAD, aucun GET).
    expect(knownArgs('library/postgres')[1]).toEqual({ tagDigest: 'sha256:pg-index', digest: 'sha256:pg-new', configDigest: 'sha256:pg-config-new' })
    const row = await cacheRow('library/postgres:17')
    expect(row).toMatchObject({ fetch_failure_count: 0, last_fetch_error: null, remote_digest: 'sha256:pg-new', remote_tag_digest: 'sha256:pg-index' })
    expect(new Date(row?.remote_checked_at ?? 0).getTime()).toBeGreaterThan(new Date(firstValid ?? 0).getTime())
    expect(view.images[0]).toMatchObject({ fetchError: null, hasError: false, lastValidDataAt: row?.remote_checked_at })
  })

  it('empreinte du tag sans digest distant (ligne d\'un verdict) → aucune empreinte connue, GET complet', async () => {
    headAwareRegistry({ 'library/postgres': { tagDigest: 'sha256:pg-index', digest: 'sha256:pg-new', configDigest: 'sha256:pg-config-new' } })
    const stacks = [stack(nextStackId(), [POSTGRES])]
    await scanThenView(stacks)
    await db.updateTable('image_digest_cache').set({ remote_digest: null }).where('image_name', '=', 'library/postgres:17').execute()

    advanceClock(60 * 60 * 1000 + 1)
    await scanThenView(stacks)

    expect(knownArgs('library/postgres')).toEqual([undefined, undefined])
  })
})

describe('Q3 - relais Docker Hub : docker.n8n.io résolu auprès de registry-1.docker.io', () => {
  const N8N = service({ image: 'docker.n8n.io/n8nio/n8n:latest', composeService: 'n8n', digest: 'sha256:n8n-old' })
  const KEY = 'docker.n8n.io/n8nio/n8n:latest'
  const HOUR = 60 * 60 * 1000

  // docker.n8n.io : défi Docker Hub (ce que renvoie ociClient avec detectDockerHubRelay) ; lscr.io :
  // registre générique ordinaire ; registry-1.docker.io : réponse donnée par le test.
  function mockRelayRegistries(dockerHub: Partial<OciDigestResult>) {
    vi.mocked(getOciManifestDigest).mockImplementation(({ registryHost, detectDockerHubRelay }) => {
      if (registryHost === 'docker.n8n.io') {
        return Promise.resolve(ociResult(detectDockerHubRelay ? { errorKind: 'dockerhub-relay' } : { digest: 'sha256:from-relay' }))
      }
      if (registryHost === 'lscr.io') return Promise.resolve(ociResult({ digest: 'sha256:duckdns', tagDigest: 'sha256:duckdns' }))
      if (registryHost === 'registry-1.docker.io') return Promise.resolve(ociResult(dockerHub))
      return Promise.resolve(ociResult({ errorKind: 'not-found' }))
    })
  }

  const callsTo = (host: string) => vi.mocked(getOciManifestDigest).mock.calls.filter(([p]) => p.registryHost === host).map(([p]) => p)

  afterEach(() => {
    delete (env as { DOCKERHUB_USERNAME?: string }).DOCKERHUB_USERNAME
    delete (env as { DOCKERHUB_TOKEN?: string }).DOCKERHUB_TOKEN
  })

  it('défi Docker Hub → même dépôt résolu sur registry-1.docker.io, statut calculé, le relais ne reçoit jamais de jeton ni d\'identifiants', async () => {
    Object.assign(env, { DOCKERHUB_USERNAME: 'me', DOCKERHUB_TOKEN: 'pat' })
    mockRelayRegistries({ digest: 'sha256:n8n-new', configDigest: 'sha256:n8n-config', tagDigest: 'sha256:n8n-index' })

    const [view] = await scanThenView([stack(nextStackId(), [N8N])])

    const relayCalls = callsTo('docker.n8n.io')
    expect(relayCalls).toHaveLength(1)
    expect(relayCalls[0]).toMatchObject({ detectDockerHubRelay: true, tokenCredentials: undefined })
    const hubCalls = callsTo('registry-1.docker.io')
    expect(hubCalls).toHaveLength(1)
    expect(hubCalls[0]).toMatchObject({ repository: 'n8nio/n8n', tag: 'latest', tokenCredentials: { username: 'me', password: 'pat' } })
    expect(imageStatus(view.images[0])).toBe('update-available')
    expect(view.images[0].verifiedVia).toBe('dockerhub')
    expect(await cacheRow(KEY)).toMatchObject({ resolved_registry: 'dockerhub', remote_digest: 'sha256:n8n-new', remote_tag_digest: 'sha256:n8n-index' })
  })

  it('429 Docker Hub → délai d\'attente Docker Hub (6 h), pas celui d\'un registre générique (1 h)', async () => {
    mockRelayRegistries({ fetchFailed: true, errorKind: 'rate-limit' })
    const before = Date.now()

    await scanThenView([stack(nextStackId(), [N8N])])

    const until = new Date((await cacheRow(KEY))?.rate_limited_until ?? 0).getTime()
    expect(until - before).toBeGreaterThanOrEqual(6 * HOUR - 1000)
    expect(callsTo('docker.n8n.io')[0].tokenCredentials).toBeUndefined()
  })

  it('relais dont le défi ne renvoie pas vers Docker Hub (lscr.io → GHCR) → registre générique inchangé', async () => {
    mockRelayRegistries({ digest: 'sha256:unused' })
    const duckdns = service({ image: 'lscr.io/linuxserver/duckdns:latest', composeService: 'duckdns', digest: 'sha256:duckdns' })

    const [view] = await scanThenView([stack(nextStackId(), [duckdns])])

    expect(callsTo('registry-1.docker.io')).toHaveLength(0)
    expect(imageStatus(view.images[0])).toBe('up-to-date')
    expect(view.images[0].verifiedVia).toBeNull()
    expect(await cacheRow('lscr.io/linuxserver/duckdns:latest')).toMatchObject({ resolved_registry: 'oci-generic' })
  })
})

describe('Q4 - stack hors Portainer : non sondée, « Non surveillée » avec sa mention', () => {
  it('aucun appel registre, mention « Stack hors Portainer », ligne de cache restée d\'avant purgée', async () => {
    const portal = service({ image: 'demo-site-portal', composeService: 'portal', digest: 'sha256:portal' })
    const unmanaged: DiscoveredStack = { name: 'demo-site', environmentId: ENV_ID, portainerStackId: null, isManaged: false, gitManaged: false, services: [portal] }
    // Ligne écrite par un sondage d'avant 2026-11-08, qui interrogeait Docker Hub pour cette image.
    await db.insertInto('image_digest_cache').values({ image_name: 'library/demo-site-portal:latest', environment_id: ENV_ID, resolution_status: 'absent', cache_stale: 0, stale_retry_count: 0 }).execute()

    const [view] = await scanThenView([unmanaged])

    expect(getOciManifestDigest).not.toHaveBeenCalled()
    expect(view.status).toBe('untracked')
    expect(view.images[0]).toMatchObject({ isUntracked: true, untrackedReason: 'unmanaged', hasError: false })
    expect(await cacheRow('library/demo-site-portal:latest')).toBeUndefined()
  })
})

// Revue Q4 : seule une liste lue en entier (conteneurs ET API stacks) peut dire qu'une stack est hors
// Portainer ou qu'une ligne est orpheline. Vrai getStacksForEnvironment (portainer.ts), vraie route
// GET /api/stacks ; seules les requêtes HTTP vers Portainer sont simulées.
describe('Q4 - stacks hors Portainer : jamais déduites d\'une lecture Portainer en échec', () => {
  const OTHER_ENV = { id: 8, name: 'host-b', status: 1, url: '', stackCount: 1 }
  const PORTAL_KEY = 'library/demo-site-portal:latest'
  let testServer: TestServer

  // Conteneur du projet compose « demo-site », tel que le renvoie Portainer.
  const PORTAL_CONTAINER = {
    Names: ['/portal'], Image: 'demo-site-portal', ImageID: 'sha256:portal-id', State: 'running',
    Labels: { 'com.docker.compose.project': 'demo-site', 'com.docker.compose.service': 'portal' },
    ImageManifestDescriptor: { digest: 'sha256:portal' },
  }

  // Portainer répond aux conteneurs ; l'API stacks échoue pour failingEnvId (sans elle, toute stack
  // passerait pour « hors Portainer ») et renvoie [] ailleurs.
  function portainerHttp(failingEnvId: number) {
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      if (url.includes('/docker/containers/json')) return Promise.resolve(new Response(JSON.stringify([PORTAL_CONTAINER]), { status: 200 }))
      if (url.includes(`"EndpointID":${failingEnvId.toString()}`)) return Promise.reject(new TypeError('fetch failed'))
      return Promise.resolve(new Response('[]', { status: 200 }))
    }))
  }

  async function seed(environmentId: number) {
    await db.insertInto('image_digest_cache').values({
      image_name: PORTAL_KEY, environment_id: environmentId, resolution_status: 'absent', cache_stale: 0, stale_retry_count: 0,
    }).execute()
  }

  const rowsOf = (environmentId: number) =>
    db.selectFrom('image_digest_cache').select('image_name').where('environment_id', '=', environmentId).execute()

  beforeEach(async () => {
    const app = express()
    app.use(express.json())
    app.use('/api', stacksRouter)
    testServer = await createTestServer(app)
    const actual = await vi.importActual<typeof import('../../services/portainer')>('../../services/portainer')
    vi.mocked(getStacksForEnvironment).mockImplementation(actual.getStacksForEnvironment)
  })

  afterEach(async () => {
    vi.unstubAllGlobals()
    await testServer.close()
  })

  it('(a) API stacks illisible (conteneurs lus) → E022 : aucune purge, aucune stack « hors Portainer »', async () => {
    await seed(ENV_ID)
    portainerHttp(ENV_ID)

    const result = await runScan('manual', 'alice', ENV_ID)

    expect(result.scanned).toBe(0)
    expect(await rowsOf(ENV_ID)).toEqual([{ image_name: PORTAL_KEY }])
    const res = await request(testServer.server).get(`/api/stacks?environmentId=${ENV_ID.toString()}`)
    expect(res.status).toBe(502)
    expect(res.body).toEqual({ error: 'STACKS_READ_FAILED', code: 'E022' })
    expect(JSON.stringify(res.body)).not.toContain('unmanaged')
  })

  it('(b) deux environnements, un en échec → seul l\'environnement lu est purgé et marqué hors Portainer', async () => {
    await seed(ENV_ID)
    await seed(OTHER_ENV.id)
    vi.mocked(getEnvironments).mockResolvedValue([
      { id: ENV_ID, name: 'host-c', status: 1, url: '', stackCount: 1 },
      OTHER_ENV,
    ])
    portainerHttp(OTHER_ENV.id)

    await runScan('manual', 'alice')

    // Environnement lu : la stack est hors Portainer, sa ligne purgée, sa mention affichée.
    expect(await rowsOf(ENV_ID)).toEqual([])
    const ok = await request(testServer.server).get(`/api/stacks?environmentId=${ENV_ID.toString()}`)
    expect(ok.status).toBe(200)
    expect((ok.body as { name: string; images: { untrackedReason: string | null }[] }[])[0]).toMatchObject({
      name: 'demo-site', images: [{ untrackedReason: 'unmanaged' }],
    })
    // Environnement en échec : ligne conservée, aucune stack renvoyée, donc aucune mention.
    expect(await rowsOf(OTHER_ENV.id)).toEqual([{ image_name: PORTAL_KEY }])
    const failed = await request(testServer.server).get(`/api/stacks?environmentId=${OTHER_ENV.id.toString()}`)
    expect(failed.status).toBe(502)
    expect(failed.body).toEqual({ error: 'STACKS_READ_FAILED', code: 'E022' })
    expect(getOciManifestDigest).not.toHaveBeenCalled()
  })
})

describe('Q2 - redirection refusée : cause explicite (E023), jamais « Accès refusé »', () => {
  const KEY = 'ghcr.io/home-assistant/home-assistant:stable'
  const HA = service({ image: 'ghcr.io/home-assistant/home-assistant:stable', composeService: 'ha', digest: 'sha256:ha-old' })

  it('redirect-refused → « Erreur » avec sa cause, persistée ; un succès suivant l\'efface', async () => {
    registry['home-assistant/home-assistant'] = { fetchFailed: true, errorKind: 'redirect-refused' }
    const stacks = [stack(nextStackId(), [HA])]

    const [view] = await scanThenView(stacks)

    expect(view.images[0]).toMatchObject({ fetchError: 'redirect-refused', hasError: true })
    expect(imageStatus(view.images[0])).toBe('error')
    expect(await cacheRow(KEY)).toMatchObject({ resolution_status: 'registry_error', registry_error_reason: 'redirect-refused' })

    registry['home-assistant/home-assistant'] = { digest: 'sha256:ha-new', tagDigest: 'sha256:ha-new' }
    advanceClock(60 * 60 * 1000 + 1)
    const [after] = await scanThenView(stacks)

    expect(after.images[0]).toMatchObject({ fetchError: null, hasError: false })
    expect(await cacheRow(KEY)).toMatchObject({ registry_error_reason: null, remote_digest: 'sha256:ha-new' })
  })

  it('autre refus définitif (identifiants rejetés) → toujours « registry », sans cause de redirection', async () => {
    registry['home-assistant/home-assistant'] = { fetchFailed: true, errorKind: 'auth-failed' }

    const [view] = await scanThenView([stack(nextStackId(), [HA])])

    expect(view.images[0]).toMatchObject({ fetchError: 'registry', hasError: true })
    expect(await cacheRow(KEY)).toMatchObject({ resolution_status: 'registry_error', registry_error_reason: null })
  })

  // Avant : setCachedDigest n'effaçait que 'absent' ; la lecture en cache relisait 'registry_error'
  // et l'image restait « Erreur » après un succès (identifiants corrigés).
  it('refus définitif puis succès → verdict registry_error effacé, plus « Erreur »', async () => {
    registry['home-assistant/home-assistant'] = { fetchFailed: true, errorKind: 'auth-failed' }
    const stacks = [stack(nextStackId(), [HA])]
    await scanThenView(stacks)

    registry['home-assistant/home-assistant'] = { digest: 'sha256:ha-old', tagDigest: 'sha256:ha-old' }
    advanceClock(60 * 60 * 1000 + 1)
    const [view] = await scanThenView(stacks)

    expect(await cacheRow(KEY)).toMatchObject({ resolution_status: null, remote_digest: 'sha256:ha-old' })
    expect(view.images[0]).toMatchObject({ fetchError: null, hasError: false })
    expect(imageStatus(view.images[0])).toBe('up-to-date')
  })
})

describe('429 : délai d\'attente tiré de la réponse (Retry-After, fenêtre ratelimit-limit)', () => {
  const MIN = 60 * 1000
  const HOUR = 60 * MIN
  const GHCR = service({ image: 'ghcr.io/home-assistant/home-assistant:stable', composeService: 'ha', digest: 'sha256:ha-old' })

  async function cooldownAfter429(image: DiscoveredService, repository: string, rateLimit: { retryAfterMs: number | null; windowMs: number | null }) {
    registry[repository] = { fetchFailed: true, errorKind: 'rate-limit', rateLimit }
    const before = Date.now()
    await scanThenView([stack(nextStackId(), [image])])
    const until = (await db.selectFrom('image_digest_cache').select('rate_limited_until').where('environment_id', '=', ENV_ID).executeTakeFirst())?.rate_limited_until
    return new Date(until ?? 0).getTime() - before
  }

  it.each([
    { title: 'Docker Hub, w=3600 (mesuré) → 1 h', hints: { retryAfterMs: null, windowMs: 1 * HOUR }, expected: 1 * HOUR },
    { title: 'Docker Hub, w=21600 (documenté) → 6 h', hints: { retryAfterMs: null, windowMs: 6 * HOUR }, expected: 6 * HOUR },
    { title: 'Docker Hub, fenêtre de 60 s → bornée à 1 h', hints: { retryAfterMs: null, windowMs: MIN }, expected: 1 * HOUR },
    { title: 'Docker Hub, fenêtre de 24 h → bornée à 6 h', hints: { retryAfterMs: null, windowMs: 24 * HOUR }, expected: 6 * HOUR },
    { title: 'Docker Hub, aucun en-tête → 6 h', hints: { retryAfterMs: null, windowMs: null }, expected: 6 * HOUR },
    { title: 'Docker Hub, Retry-After 10 min (avec w=3600) → Retry-After l\'emporte', hints: { retryAfterMs: 10 * MIN, windowMs: 1 * HOUR }, expected: 10 * MIN },
    { title: 'Docker Hub, Retry-After 2 s → borné à 1 min', hints: { retryAfterMs: 2000, windowMs: null }, expected: MIN },
    { title: 'Docker Hub, Retry-After 2 jours → borné à 6 h', hints: { retryAfterMs: 48 * HOUR, windowMs: null }, expected: 6 * HOUR },
  ])('$title', async ({ hints, expected }) => {
    const elapsed = await cooldownAfter429(POSTGRES, 'library/postgres', hints)

    expect(elapsed).toBeGreaterThanOrEqual(expected - 1000)
    expect(elapsed).toBeLessThanOrEqual(expected + 1000)
  })

  it.each([
    { title: 'GHCR, aucun en-tête → 1 h', hints: { retryAfterMs: null, windowMs: null }, expected: 1 * HOUR },
    { title: 'GHCR, Retry-After 2 h → 2 h', hints: { retryAfterMs: 2 * HOUR, windowMs: null }, expected: 2 * HOUR },
    { title: 'GHCR, fenêtre w= ignorée (règle Docker Hub) → 1 h', hints: { retryAfterMs: null, windowMs: 6 * HOUR }, expected: 1 * HOUR },
  ])('$title', async ({ hints, expected }) => {
    const elapsed = await cooldownAfter429(GHCR, 'home-assistant/home-assistant', hints)

    expect(elapsed).toBeGreaterThanOrEqual(expected - 1000)
    expect(elapsed).toBeLessThanOrEqual(expected + 1000)
  })
})

describe('T5 - image épinglée par digest : la référence déclarée dans le compose prime', () => {
  const OLD = `sha256:${'1'.repeat(64)}`
  const NEW = `sha256:${'2'.repeat(64)}`
  const PIN = `sha256:${'3'.repeat(64)}`

  beforeEach(() => {
    registry['acme/app'] = { digest: NEW, configDigest: 'sha256:app-config-new', tagDigest: NEW }
    registry['acme/pin'] = { digest: NEW, configDigest: 'sha256:pin-config-new', tagDigest: NEW }
  })

  function registryCallsFor(repository: string): number {
    return vi.mocked(getOciManifestDigest).mock.calls.filter(([p]) => p.repository === repository).length
  }

  it.each([
    { title: 'depot@sha256', declared: `ghcr.io/acme/pin@${PIN}` },
    { title: 'depot:tag@sha256', declared: `ghcr.io/acme/pin:1.4@${PIN}` },
  ])('compose $title : « Non surveillée », raison digest-pinned, aucun appel registre, non hissable', async ({ declared }) => {
    vi.mocked(getStackFile).mockResolvedValue(`services:\n  pin:\n    image: ${declared}\n`)
    const stacks = [stack(nextStackId(), [service({ image: declared, composeService: 'pin', digest: PIN })])]

    const [view] = await scanThenView(stacks)

    expect(view?.images[0]).toMatchObject({ isUntracked: true, untrackedReason: 'digest-pinned', hasUpdate: false, remoteDigest: null, hasError: false })
    expect(view?.status).toBe('untracked')
    expect(view?.hoistable).toBe(false)
    expect(registryCallsFor('acme/pin')).toBe(0)
    expect(await db.selectFrom('image_digest_cache').selectAll().where('environment_id', '=', ENV_ID).execute()).toEqual([])
  })

  it('conteneur affiché depot@sha256 mais compose sur un tag : surveillé, comparé, hissable (le compose prime)', async () => {
    vi.mocked(getStackFile).mockResolvedValue('services:\n  app:\n    image: ghcr.io/acme/app:latest\n')
    const stacks = [stack(nextStackId(), [service({ image: `ghcr.io/acme/app@${OLD}`, composeService: 'app', digest: OLD })])]

    const [view] = await scanThenView(stacks)

    expect(view?.images[0]).toMatchObject({ name: 'ghcr.io/acme/app:latest', isUntracked: false, untrackedReason: null, hasUpdate: true })
    expect(view?.hoistable).toBe(true)
    expect(registryCallsFor('acme/app')).toBeGreaterThan(0)
  })

  it('tag avancé (Docker affiche sha256 pur) et compose sur un tag : surveillé, jamais « Épinglée par digest »', async () => {
    vi.mocked(getStackFile).mockResolvedValue('services:\n  app:\n    image: ghcr.io/acme/app:latest\n')
    const stacks = [stack(nextStackId(), [service({ image: OLD, composeService: 'app', digest: OLD })])]

    const [view] = await scanThenView(stacks)

    expect(view?.images[0]).toMatchObject({ isUntracked: false, untrackedReason: null, hasUpdate: true })
    expect(view?.hoistable).toBe(true)
  })

  it('compose illisible et conteneur depot@sha256 : prudence, « Épinglée par digest », aucun appel registre', async () => {
    vi.mocked(getStackFile).mockRejectedValue(new Error('PORTAINER_HTTP_ERROR_500'))
    const stacks = [stack(nextStackId(), [service({ image: `ghcr.io/acme/pin@${PIN}`, composeService: 'pin', digest: PIN })])]

    const [view] = await scanThenView(stacks)

    expect(view?.images[0]).toMatchObject({ isUntracked: true, untrackedReason: 'digest-pinned', hasUpdate: false })
    expect(registryCallsFor('acme/pin')).toBe(0)
  })

  it('après un E024 : anciens conteneurs affichés sha256, tag avancé, compose sur le tag → toujours surveillé et hissable', async () => {
    const id = nextStackId()
    vi.mocked(getStackFile).mockResolvedValue('services:\n  app:\n    image: ghcr.io/acme/app:latest\n')
    vi.mocked(getStackIdentity).mockResolvedValue({ name: `stack-${id.toString()}`, environmentId: ENV_ID })
    const before = [stack(id, [service({ image: 'ghcr.io/acme/app:latest', composeService: 'app', digest: OLD })])]
    await scanThenView(before)
    const { PortainerHttpError } = await import('../../lib/portainerHttpError')
    vi.mocked(redeployStack).mockImplementationOnce(async (_s: number, _e: number, hooks = {}) => {
      await hooks.beforePut?.({ updateDateBefore: null })
      throw new PortainerHttpError('PORTAINER_HTTP_ERROR_500', 500, true)
    })
    const { jobId } = await enqueueRedeploy(id, `stack-${id.toString()}`, ENV_ID, 'alice')
    const job = await vi.waitFor(async () => {
      const row = await db.selectFrom('deploy_jobs').selectAll().where('id', '=', jobId).executeTakeFirstOrThrow()
      expect(['error', 'unknown', 'success']).toContain(row.status)
      return row
    }, { timeout: 5000, interval: 20 })
    expect(job).toMatchObject({ status: 'error', result_code: 'E024' })

    // Ce que Portainer laisse après un E024 : l'ancien conteneur tourne encore, son tag a avancé sur l'hôte.
    const after = [stack(id, [service({ image: OLD, composeService: 'app', digest: OLD })])]
    const [view] = await scanThenView(after)

    expect(view?.images[0]).toMatchObject({ isUntracked: false, untrackedReason: null, hasUpdate: true })
    expect(view?.hoistable).toBe(true)
  })

  it('hissage : un service épinglé n\'est jamais attendu, même si son dépôt a une ligne de cache « latest » ailleurs', async () => {
    const id = nextStackId()
    vi.mocked(getStackFile).mockResolvedValue(`services:\n  app:\n    image: ghcr.io/acme/app:latest\n  pin:\n    image: ghcr.io/acme/pin@${PIN}\n`)
    vi.mocked(getStackIdentity).mockResolvedValue({ name: `stack-${id.toString()}`, environmentId: ENV_ID })
    const stacks = [stack(id, [
      service({ image: 'ghcr.io/acme/app:latest', composeService: 'app', digest: OLD }),
      service({ image: `ghcr.io/acme/pin@${PIN}`, composeService: 'pin', digest: PIN }),
    ])]
    await scanThenView(stacks)
    // Ancienne clé de l'image épinglée (avant T5, depot@sha256 se lisait depot:latest), mise à jour connue.
    await db.insertInto('image_digest_cache').values({
      image_name: 'ghcr.io/acme/pin:latest', environment_id: ENV_ID, cache_stale: 0, remote_digest: NEW, remote_config_digest: 'sha256:x',
    }).onConflict(oc => oc.columns(['image_name', 'environment_id']).doUpdateSet({ remote_digest: NEW, cache_stale: 0 })).execute()

    const { jobId } = await enqueueRedeploy(id, `stack-${id.toString()}`, ENV_ID, 'alice')
    await vi.waitFor(async () => {
      const row = await db.selectFrom('deploy_jobs').select('status').where('id', '=', jobId).executeTakeFirstOrThrow()
      expect(['error', 'unknown', 'success']).toContain(row.status)
    }, { timeout: 5000, interval: 20 })

    const rows = await db.selectFrom('deploy_job_services').select(['compose_service', 'expects_change']).where('job_id', '=', jobId).orderBy('compose_service').execute()
    expect(rows).toEqual([{ compose_service: 'app', expects_change: 1 }, { compose_service: 'pin', expects_change: 0 }])
  })
})

// Cache de résolution du compose (correctif du banc du 2026-12-07) : chaque scénario enchaîne ses étapes sur UNE même
// stack, comme en réel. Un cache vide à chaque cas ne prouve rien : le défaut n'apparaissait qu'après un hissage, qui
// avait mis en cache le compose d'avant l'épinglage.
describe('T5 - cache de résolution du compose, étapes enchaînées sur une même stack', () => {
  const OLD = `sha256:${'4'.repeat(64)}`
  const NEW = `sha256:${'5'.repeat(64)}`
  const TAG = 'ghcr.io/acme/app:latest'
  const PINNED = `ghcr.io/acme/app@${OLD}`
  const composeWith = (image: string) => `services:\n  app:\n    image: ${image}\n`
  let testServer: TestServer

  beforeEach(async () => {
    registry['acme/app'] = { digest: NEW, configDigest: 'sha256:app-config-new', tagDigest: NEW }
    const app = express()
    app.use(express.json())
    app.use('/api', jobsRouter)
    testServer = await createTestServer(app)
  })

  afterEach(async () => {
    await testServer.close()
  })

  function app(containerId: string, image: string, digest: string): DiscoveredService {
    return service({ image, composeService: 'app', digest, containerId, imageId: `sha256:id-${containerId}` })
  }

  async function view(id: number, svc: DiscoveredService) {
    const stacks = [stack(id, [svc])]
    vi.mocked(getStacksForEnvironment).mockResolvedValue(stacks)
    const [v] = await buildStacks(ENV_ID, stacks, PLATFORM)
    if (v === undefined) throw new Error('vue absente')
    return v
  }

  async function hoist(id: number) {
    const res = await request(testServer.server).post(`/api/stacks/${id.toString()}/redeploy`).send({})
    const jobId = (res.body as { jobId?: string }).jobId
    if (jobId !== undefined) {
      await vi.waitFor(async () => {
        const row = await db.selectFrom('deploy_jobs').select('status').where('id', '=', jobId).executeTakeFirstOrThrow()
        expect(['error', 'unknown', 'success', 'interrupted']).toContain(row.status)
      }, { timeout: 5000, interval: 20 })
    }
    return { status: res.status, body: res.body as Record<string, unknown>, jobId }
  }

  it('a. hissage, épinglage depot@sha256 : « Épinglée par digest », hissage refusé sans PUT ; retour au tag : surveillée', async () => {
    const id = nextStackId()
    vi.mocked(getStackIdentity).mockResolvedValue({ name: `stack-${id.toString()}`, environmentId: ENV_ID })
    vi.mocked(getStackFile).mockResolvedValue(composeWith(TAG))
    await scanThenView([stack(id, [app('c1', TAG, OLD)])])
    expect((await view(id, app('c1', TAG, OLD))).hoistable).toBe(true)

    // HISSER : la garde E021 relit le compose (tag) et le met en cache ; le conteneur est recréé sur NEW.
    vi.mocked(redeployStack).mockImplementationOnce(async (_s: number, _e: number, hooks = {}) => {
      await hooks.beforePut?.({ updateDateBefore: null })
      vi.mocked(getStacksForEnvironment).mockResolvedValue([stack(id, [app('c2', TAG, NEW)])])
      return { updateDateBefore: null, response: { status: 1, deploymentStatus: [] } }
    })
    expect((await hoist(id)).status).toBe(200)
    const puts = vi.mocked(redeployStack).mock.calls.length

    // Retour arrière manuel : compose épinglé sur l'ancien digest, conteneur recréé.
    vi.mocked(getStackFile).mockResolvedValue(composeWith(PINNED))
    const pinned = await view(id, app('c3', PINNED, OLD))
    expect(pinned.images[0]).toMatchObject({ isUntracked: true, untrackedReason: 'digest-pinned', hasUpdate: false })
    expect(pinned.hoistable).toBe(false)
    const refused = await hoist(id)
    expect(refused.status).toBe(409)
    expect(vi.mocked(redeployStack).mock.calls.length).toBe(puts)

    // Retour au tag d'origine.
    vi.mocked(getStackFile).mockResolvedValue(composeWith(TAG))
    const back = await view(id, app('c4', TAG, NEW))
    expect(back.images[0]).toMatchObject({ isUntracked: false, untrackedReason: null, hasUpdate: false })
  })

  it('b. E024, conteneur orphelin affiché depot@X : « Mise à jour », hissable ; puis épinglage sur ce même X : non hissable', async () => {
    const id = nextStackId()
    vi.mocked(getStackIdentity).mockResolvedValue({ name: `stack-${id.toString()}`, environmentId: ENV_ID })
    vi.mocked(getStackFile).mockResolvedValue(composeWith(TAG))
    await scanThenView([stack(id, [app('c1', TAG, OLD)])])
    const { PortainerHttpError } = await import('../../lib/portainerHttpError')
    vi.mocked(redeployStack).mockImplementationOnce(async (_s: number, _e: number, hooks = {}) => {
      await hooks.beforePut?.({ updateDateBefore: null })
      throw new PortainerHttpError('PORTAINER_HTTP_ERROR_500', 500, true)
    })
    const failed = await hoist(id)
    expect(await db.selectFrom('deploy_jobs').select(['status', 'result_code']).where('id', '=', failed.jobId ?? '').executeTakeFirst())
      .toEqual({ status: 'error', result_code: 'E024' })

    // Même conteneur, affiché depot@X : le compose déclare toujours le tag.
    const orphan = await view(id, app('c1', PINNED, OLD))
    expect(orphan.images[0]).toMatchObject({ isUntracked: false, untrackedReason: null, hasUpdate: true })
    expect(orphan.hoistable).toBe(true)

    // L'utilisateur épingle ce même X : image affichée identique, conteneur nouveau.
    vi.mocked(getStackFile).mockResolvedValue(composeWith(PINNED))
    const pinned = await view(id, app('c2', PINNED, OLD))
    expect(pinned.images[0]).toMatchObject({ untrackedReason: 'digest-pinned', hasUpdate: false })
    expect(pinned.hoistable).toBe(false)
  })

  it('c. dix lectures du tableau de bord d\'affilée après un épinglage : une seule relecture du compose', async () => {
    const id = nextStackId()
    vi.mocked(getStackFile).mockResolvedValue(composeWith(TAG))
    await scanThenView([stack(id, [app('c1', TAG, OLD)])])
    vi.mocked(getStackFile).mockClear()
    vi.mocked(getStackFile).mockResolvedValue(composeWith(PINNED))

    const results: unknown[] = []
    for (let i = 0; i < 10; i++) results.push((await view(id, app('c2', PINNED, OLD))).images[0]?.untrackedReason)

    expect(results).toEqual(Array(10).fill('digest-pinned'))
    expect(vi.mocked(getStackFile)).toHaveBeenCalledTimes(1)
  })

  it('d. relecture en échec : non hissable, pas de mise en cache ; rétablie à la lecture suivante', async () => {
    const id = nextStackId()
    vi.mocked(getStackFile).mockResolvedValue(composeWith(TAG))
    await scanThenView([stack(id, [app('c1', TAG, OLD)])])

    vi.mocked(getStackFile).mockRejectedValueOnce(new Error('PORTAINER_HTTP_ERROR_502'))
    const unknown = await view(id, app('c1', PINNED, OLD))
    expect(unknown.hoistable).toBe(false)

    const known = await view(id, app('c1', PINNED, OLD))
    expect(known.images[0]).toMatchObject({ isUntracked: false, untrackedReason: null, hasUpdate: true })
    expect(known.hoistable).toBe(true)
  })
})
