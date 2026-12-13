import { describe, it, expect, vi, beforeEach } from 'vitest'
import { normalizeImageRef, cacheKeyFor } from '../../services/imageVersion'

const mockEnv = {
  MAX_CONCURRENT_DEPLOYS_PER_ENV: 2,
  DEPLOY_TIMEOUT_SECONDS: 0,
  excludedStacks: ['excluded-stack'],
}

// Garde E021 (image construite localement) : couverte de bout en bout par
// imageClassification.integration.test.ts - ici, aucun service local.
vi.mock('../../services/localBuild', () => ({
  assertNoLocalBuild: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('../../config/env', () => ({
  env: mockEnv,
}))

vi.mock('../../logger', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
    debug: vi.fn(),
  },
}))

vi.mock('../../services/portainer', () => ({
  redeployStack: vi.fn(async (_stackId: number, _environmentId: number, hooks: { beforePut?: (state: { updateDateBefore: number | null }) => Promise<void> } = {}) => {
    // Comme le vrai : intention validée (beforePut) avant le PUT, puis réponse d'un Portainer synchrone (Status 1).
    await hooks.beforePut?.({ updateDateBefore: null })
    return { updateDateBefore: null, response: { status: 1, deploymentStatus: [] } }
  }),
  getStackIdentity: vi.fn().mockResolvedValue({ name: 'myapp', environmentId: 1 }),
  getStacksForEnvironment: vi.fn().mockReturnValue(Promise.resolve([])),
  getEnvironmentPlatform: vi.fn().mockReturnValue(Promise.resolve({ architecture: 'amd64', os: 'linux' })),
  getEnvironments: vi.fn().mockReturnValue(
    Promise.resolve([{ id: 1, name: 'Prod', status: 1, url: '', stackCount: 0 }])
  ),
}))

vi.mock('../../services/registry', () => ({
  getRemoteDigest: vi.fn(),
  getResolutionStatus: vi.fn().mockResolvedValue(null),
  setResolutionStatus: vi.fn(),
}))

// Mocked as a black box, same rationale as scanner.test.ts: verifyDigestsAfterDeploy only
// ever calls resolveEffectiveImageRef, never resolveDanglingImage directly.
vi.mock('../../services/composeResolver', () => ({
  resolveEffectiveImageRef: vi.fn(),
}))

vi.mock('../../services/ntfy', () => ({
  sendDeployNotification: vi.fn().mockResolvedValue(undefined),
}))

// État Portainer « ok » par défaut : le hissage est permis.
vi.mock('../../services/portainerStatus', () => ({
  getHoistBlocker: vi.fn().mockReturnValue(null),
  getPortainerStatus: vi.fn().mockReturnValue({ status: 'ok', version: '2.39.4', checkedAt: '2026-11-16T00:00:00.000Z' }),
}))

const mockDbChain = {
  select: vi.fn(),
  set: vi.fn(),
  values: vi.fn(),
  where: vi.fn(),
  returning: vi.fn(),
  onConflict: vi.fn(),
  execute: vi.fn().mockResolvedValue([]),
  executeTakeFirst: vi.fn().mockResolvedValue(null),
}

// Ligne de cache rendue à l'instantané d'avant le PUT (select sur image_digest_cache) : null par défaut (aucune
// mise à jour connue, aucun service attendu). Une mise à jour connue rend le service attendu (expects_change), dont
// la phase verifying exige la recréation sur la nouvelle image.
const snapshotCache: { row: { remote_digest: string | null; remote_config_digest: string | null } | null; lastTable: string } = { row: null, lastTable: '' }
const KNOWN_UPDATE = { remote_digest: 'sha256:remote-new', remote_config_digest: 'sha256:config-new' }
function defaultExecuteTakeFirst(): Promise<unknown> {
  // Écriture de fin de job (finishJob, gardée sur un job encore actif) : une ligne modifiée.
  if (snapshotCache.lastTable === 'update:deploy_jobs') return Promise.resolve({ numUpdatedRows: 1n })
  return Promise.resolve(snapshotCache.lastTable === 'image_digest_cache' ? snapshotCache.row : null)
}

// Make chain methods return themselves for fluent API
Object.keys(mockDbChain).forEach(key => {
  if (key !== 'execute' && key !== 'executeTakeFirst' && key !== 'onConflict') {
    const method = mockDbChain[key as keyof typeof mockDbChain]
    method.mockReturnValue(mockDbChain)
  }
})

// Ligne de comparaison écrite par digestCache.ts (insertInto…onConflict.doUpdateSet) : les champs
// mis à jour arrivent dans le même mockDbChain.set que les updateTable(…).set(…) de deployQueue.ts.
mockDbChain.onConflict.mockImplementation((build: (oc: { columns: () => { doUpdateSet: typeof mockDbChain.set } }) => unknown) => {
  build({ columns: () => ({ doUpdateSet: mockDbChain.set }) })
  return mockDbChain
})

vi.mock('../../db/client', () => {
  const db = {
    selectFrom: vi.fn((table: string) => {
      snapshotCache.lastTable = table
      return mockDbChain
    }),
    updateTable: vi.fn((table: string) => {
      snapshotCache.lastTable = `update:${table}`
      return mockDbChain
    }),
    insertInto: vi.fn().mockReturnValue(mockDbChain),
    fn: { count: vi.fn().mockReturnValue({ as: vi.fn().mockReturnValue('count') }) },
    // Écritures d'avant le PUT (put_sent_at, instantané) : même chaîne simulée, dans la transaction.
    transaction: () => ({ execute: (run: (trx: unknown) => Promise<unknown>) => run(db) }),
  }
  return { db }
})

// Default: no dangling-image resolution ever attempted - existing tests in this file (a
// normal tagged image, timing out or not) stay unaffected by the composeResolver mock,
// same fallback shape as scanner.test.ts's defaultResolveEffectiveImageRef.
function defaultResolveEffectiveImageRef(image: string) {
  return { image, ref: normalizeImageRef(image), resolutionAttempted: false, resolved: false }
}

// Le job retient le nom relu dans Portainer : c'est lui qui doit correspondre aux stacks simulées.
async function stackNamedInPortainer(name: string) {
  const { getStackIdentity } = await import('../../services/portainer')
  vi.mocked(getStackIdentity).mockResolvedValue({ name, environmentId: 1 })
}

describe('deployQueue service', () => {
  beforeEach(async () => {
    vi.clearAllMocks()
    mockEnv.DEPLOY_TIMEOUT_SECONDS = 0
    mockEnv.MAX_CONCURRENT_DEPLOYS_PER_ENV = 2
    await stackNamedInPortainer('myapp')
    const { resolveEffectiveImageRef } = await import('../../services/composeResolver')
    ;(resolveEffectiveImageRef as ReturnType<typeof vi.fn>).mockImplementation(defaultResolveEffectiveImageRef)
    // Restore chain methods
    Object.keys(mockDbChain).forEach(key => {
      if (key !== 'execute' && key !== 'executeTakeFirst' && key !== 'onConflict') {
        const method = mockDbChain[key as keyof typeof mockDbChain]
        method.mockReturnValue(mockDbChain)
      }
    })
    mockDbChain.execute.mockResolvedValue([])
    snapshotCache.row = null
    mockDbChain.executeTakeFirst.mockImplementation(defaultExecuteTakeFirst)
  })

  describe('processJob : identité relue au démarrage du job', () => {
    it("environnement relu différent → recherche, PUT et historique sur l'environnement relu", async () => {
      const { getStackIdentity, getEnvironments, getStacksForEnvironment, redeployStack } = await import('../../services/portainer')
      vi.mocked(getStackIdentity).mockResolvedValueOnce({ name: 'myapp', environmentId: 7 })
      vi.mocked(getEnvironments).mockResolvedValue([
        { id: 1, name: 'Prod', status: 1, url: '', stackCount: 0 },
        { id: 7, name: 'Staging', status: 1, url: '', stackCount: 0 },
      ] as never)

      const { enqueueRedeploy } = await import('../../services/deployQueue')
      await enqueueRedeploy(1, 'myapp', 1, 'alice')

      await vi.waitFor(() => { expect(redeployStack).toHaveBeenCalledWith(1, 7, { beforePut: expect.any(Function) }) })
      expect(getStacksForEnvironment).toHaveBeenCalledWith(7)
      await vi.waitFor(() => {
        expect(mockDbChain.values).toHaveBeenCalledWith(expect.objectContaining({ stack_name: 'myapp', environment: 'Staging' }))
      })
    })

    it('stack exclue au démarrage du job → E020, aucun redéploiement, historique et notification au vrai nom', async () => {
      const { getStackIdentity, redeployStack } = await import('../../services/portainer')
      const { sendDeployNotification } = await import('../../services/ntfy')
      vi.mocked(getStackIdentity).mockResolvedValueOnce({ name: 'excluded-stack', environmentId: 1 })

      const { enqueueRedeploy } = await import('../../services/deployQueue')
      await enqueueRedeploy(1, 'nom-de-la-route', 1, 'alice')

      await vi.waitFor(() => {
        expect(sendDeployNotification).toHaveBeenCalledWith({ stackName: 'excluded-stack', status: 'error' })
      })
      expect(redeployStack).not.toHaveBeenCalled()
      expect(mockDbChain.set).toHaveBeenCalledWith(expect.objectContaining({
        status: 'error',
        error_message: expect.stringContaining('errors.md#e020') as string,
      }))
      expect(mockDbChain.values).toHaveBeenCalledWith(expect.objectContaining({ stack_name: 'excluded-stack', status: 'error' }))
    })

    // Avant 2026-11-08 : liste vide, digest « avant » inconnu, et le PUT partait à l'aveugle.
    it('liste des conteneurs illisible avant hissage → E018, aucun redéploiement', async () => {
      const { getStacksForEnvironment, redeployStack } = await import('../../services/portainer')
      const { StacksReadError } = await import('../../lib/stacksReadError')
      const { sendDeployNotification } = await import('../../services/ntfy')
      vi.mocked(getStacksForEnvironment).mockRejectedValueOnce(new StacksReadError(1, 'fetch failed'))

      const { enqueueRedeploy } = await import('../../services/deployQueue')
      await enqueueRedeploy(1, 'myapp', 1, 'alice')

      await vi.waitFor(() => {
        expect(sendDeployNotification).toHaveBeenCalledWith({ stackName: 'myapp', status: 'error' })
      })
      expect(redeployStack).not.toHaveBeenCalled()
      expect(mockDbChain.set).toHaveBeenCalledWith(expect.objectContaining({
        status: 'error',
        error_message: expect.stringContaining('errors.md#e018') as string,
      }))
    })

    it('relecture du nom impossible → aucun redéploiement, historique au nom relu par la route', async () => {
      const { getStackIdentity, redeployStack } = await import('../../services/portainer')
      const { sendDeployNotification } = await import('../../services/ntfy')
      vi.mocked(getStackIdentity).mockRejectedValueOnce(new Error('Unable to read stack 1 identity from Portainer'))

      const { enqueueRedeploy } = await import('../../services/deployQueue')
      await enqueueRedeploy(1, 'nom-de-la-route', 1, 'alice')

      await vi.waitFor(() => {
        expect(sendDeployNotification).toHaveBeenCalledWith({ stackName: 'nom-de-la-route', status: 'error' })
      })
      expect(redeployStack).not.toHaveBeenCalled()
    })
  })

  describe('enqueueRedeploy', () => {
    it('crée un nouveau job et retourne alreadyExists: false', async () => {
      mockDbChain.executeTakeFirst.mockResolvedValue(null)

      const { enqueueRedeploy } = await import('../../services/deployQueue')
      const result = await enqueueRedeploy(1, 'myapp', 1, 'alice')

      expect(result.alreadyExists).toBe(false)
      expect(result.jobId).toBeTruthy()
      expect(typeof result.jobId).toBe('string')
    })

    it('retourne alreadyExists: true si job actif existe déjà', async () => {
      mockDbChain.executeTakeFirst.mockResolvedValue({ id: 'existing-job-id' })

      const { enqueueRedeploy } = await import('../../services/deployQueue')
      const result = await enqueueRedeploy(1, 'myapp', 1, 'alice')

      expect(result.alreadyExists).toBe(true)
      expect(result.jobId).toBe('existing-job-id')
    })

    it("job existant en verifying → alreadyExists: true, jobId de l'existant, aucun nouveau job créé", async () => {
      // The guard query's WHERE clause (status IN ('queued', 'running', 'deploying',
      // 'verifying')) is real Kysely code, not re-evaluated by this mock - this test
      // documents the caller-facing contract (a matched row → alreadyExists) rather than
      // proving the SQL filter itself, which is real Kysely/SQLite, not mocked here.
      mockDbChain.executeTakeFirst.mockResolvedValue({ id: 'verifying-job-id' })
      const { db } = await import('../../db/client')

      const { enqueueRedeploy } = await import('../../services/deployQueue')
      const result = await enqueueRedeploy(1, 'myapp', 1, 'alice')

      expect(result.alreadyExists).toBe(true)
      expect(result.jobId).toBe('verifying-job-id')
      expect(db.insertInto).not.toHaveBeenCalledWith('deploy_jobs')
    })

    it("job existant passé de verifying à success → alreadyExists: false, nouveau job créé normalement (non-régression : le garde-fou ne bloque pas un redeploy légitime une fois la vérification terminée)", async () => {
      mockDbChain.executeTakeFirst.mockResolvedValue(null)
      const { db } = await import('../../db/client')

      const { enqueueRedeploy } = await import('../../services/deployQueue')
      const result = await enqueueRedeploy(1, 'myapp', 1, 'alice')

      expect(result.alreadyExists).toBe(false)
      expect(db.insertInto).toHaveBeenCalledWith('deploy_jobs')
      expect(mockDbChain.values).toHaveBeenCalledWith(expect.objectContaining({ status: 'queued' }))
    })
  })

  describe('getJobStatus', () => {
    it('retourne null pour un jobId inconnu', async () => {
      mockDbChain.executeTakeFirst.mockResolvedValue(null)

      const { getJobStatus } = await import('../../services/deployQueue')
      const status = await getJobStatus('unknown-id')

      expect(status).toBeNull()
    })

    // Ligne de deploy_jobs lue par getJobStatus : colonnes de suivi nulles sauf mention.
    function jobRow(overrides: Record<string, unknown>) {
      return { status: 'running', result_code: null, finished_at: null, started_at: '2026-07-14T10:00:00.000Z', put_sent_at: null, portainer_mode: null, verifying_since: null, ...overrides }
    }

    it('retourne le statut, le code et updatedAt d\'un job existant', async () => {
      const now = new Date().toISOString()
      mockDbChain.executeTakeFirst.mockResolvedValue(jobRow({ status: 'running', started_at: now }))

      const { getJobStatus } = await import('../../services/deployQueue')
      const status = await getJobStatus('some-job-id')

      expect(status).toMatchObject({ status: 'running', code: null, updatedAt: now })
    })

    it('utilise finished_at si disponible', async () => {
      const finishedAt = new Date().toISOString()
      mockDbChain.executeTakeFirst.mockResolvedValue(jobRow({ status: 'success', finished_at: finishedAt }))

      const { getJobStatus } = await import('../../services/deployQueue')
      const status = await getJobStatus('done-job-id')

      expect(status?.updatedAt).toBe(finishedAt)
    })

    it.each([
      ['unknown', 'E027', 'E027'],
      ['error', 'E024', 'E024'],
      ['unknown', 'E009', 'E009'],
      // Refus avant le PUT : codes exposés eux aussi (filtre du catalogue, étape 5).
      ['error', 'E018', 'E018'],
      ['error', 'E019', 'E019'],
      ['error', 'E020', 'E020'],
      ['error', 'E021', 'E021'],
      // Refus au démarrage du job (état Portainer) : pas de toast dédié, code non exposé.
      ['error', 'E001', null],
      ['error', null, null],
      // Valeur hors du catalogue des résultats : jamais transmise telle quelle.
      ['error', 'E999', null],
    ])('statut %s, result_code %s → code %s (jamais error_message)', async (jobStatus, resultCode, expected) => {
      mockDbChain.executeTakeFirst.mockResolvedValue(jobRow({ status: jobStatus, result_code: resultCode, error_message: 'texte interne' }))

      const { getJobStatus } = await import('../../services/deployQueue')
      const status = await getJobStatus('some-job-id')

      expect(status?.code).toBe(expected)
      expect(JSON.stringify(status)).not.toContain('texte interne')
    })

    it.each([
      ['PUT pas encore parti (queued, running) : started_at + 20 min + DEPLOY_TIMEOUT_SECONDS', {}, '2026-07-14T10:23:00.000Z'],
      ['PUT parti, mode pas encore connu : put_sent_at + 20 min + DEPLOY_TIMEOUT_SECONDS', { status: 'deploying', put_sent_at: '2026-07-14T10:01:00.000Z' }, '2026-07-14T10:24:00.000Z'],
      ['deploying synchrone ou issue inconnue : put_sent_at + 20 min + DEPLOY_TIMEOUT_SECONDS', { status: 'deploying', put_sent_at: '2026-07-14T10:01:00.000Z', portainer_mode: 'unknown' }, '2026-07-14T10:24:00.000Z'],
      ['deploying asynchrone : put_sent_at + 16 min + DEPLOY_TIMEOUT_SECONDS', { status: 'deploying', put_sent_at: '2026-07-14T10:01:00.000Z', portainer_mode: 'async' }, '2026-07-14T10:20:00.000Z'],
      ['verifying : verifying_since + DEPLOY_TIMEOUT_SECONDS', { status: 'verifying', put_sent_at: '2026-07-14T10:01:00.000Z', portainer_mode: 'sync', verifying_since: '2026-07-14T10:05:00.000Z' }, '2026-07-14T10:08:00.000Z'],
    ])('deadlineAt, %s', async (_label, overrides, expected) => {
      mockEnv.DEPLOY_TIMEOUT_SECONDS = 180
      mockDbChain.executeTakeFirst.mockResolvedValue(jobRow(overrides))

      const { getJobStatus } = await import('../../services/deployQueue')
      const status = await getJobStatus('some-job-id')

      expect(status?.deadlineAt).toBe(expected)
    })
  })

  describe('processJob - phase verifying à son échéance (DEPLOY_TIMEOUT_SECONDS: 0 → un seul relevé), E009', () => {
    it('service attendu jamais relevé sur la nouvelle image : job unknown E009 (jamais success ni error), cache_stale sur son entrée', async () => {
      snapshotCache.row = KNOWN_UPDATE
      const { getStacksForEnvironment } = await import('../../services/portainer')
      ;(getStacksForEnvironment as ReturnType<typeof vi.fn>).mockReturnValue(
        Promise.resolve([
          {
            name: 'myapp',
            environmentId: 1,
            portainerStackId: 1,
            isManaged: true,
            services: [
              { containerName: 'myapp_web_1', image: 'nginx:latest', digest: 'sha256:same', state: 'running' },
            ],
          },
        ])
      )

      const { enqueueRedeploy } = await import('../../services/deployQueue')
      await enqueueRedeploy(1, 'myapp', 1, 'alice')

      await vi.waitFor(() => {
        const staleCall = mockDbChain.set.mock.calls.find(
          call => Object.keys(call[0] as Record<string, unknown>).length === 1 && (call[0] as Record<string, unknown>)['cache_stale'] === 1
        )
        expect(staleCall).toBeDefined()
      })

      const { logger } = await import('../../logger')
      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ containerName: 'myapp_web_1' }),
        expect.stringContaining('Timed out')
      )
      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ containerName: 'myapp_web_1' }),
        expect.stringContaining('(see docs/errors.md#e009)')
      )

      expect(mockDbChain.set).toHaveBeenCalledWith(expect.objectContaining({ status: 'verifying', verifying_since: expect.any(String) }))
      expect(mockDbChain.set).toHaveBeenCalledWith(expect.objectContaining({ status: 'unknown', result_code: 'E009', finished_at: expect.any(String) }))
      expect(mockDbChain.set.mock.calls.some(call => ['success', 'error'].includes(String((call[0] as Record<string, unknown>)['status'])))).toBe(false)

      // Assertion directe sur la valeur exacte de la clé utilisée dans le WHERE - sans ça,
      // ce site (deployQueue.ts:255) n'était couvert par aucune vérification indépendante
      // de la chaîne produite par ${ref.repository}:${ref.tag}.
      expect(mockDbChain.where).toHaveBeenCalledWith('image_name', '=', 'library/nginx:latest')
    })

    it("image confirmée resolution_status: 'local' → ne marque PAS cache_stale (rien à revérifier), log WARN adapté", async () => {
      snapshotCache.row = KNOWN_UPDATE
      const { getResolutionStatus } = await import('../../services/registry')
      ;(getResolutionStatus as ReturnType<typeof vi.fn>).mockResolvedValueOnce('local')

      const { getStacksForEnvironment } = await import('../../services/portainer')
      ;(getStacksForEnvironment as ReturnType<typeof vi.fn>).mockReturnValue(
        Promise.resolve([
          {
            name: 'myapp',
            environmentId: 1,
            portainerStackId: 1,
            isManaged: true,
            services: [
              { containerName: 'myapp_local_1', image: 'demo-site-portal:latest', imageId: 'sha256:local1', digest: 'sha256:same', state: 'running' },
            ],
          },
        ])
      )

      const { enqueueRedeploy } = await import('../../services/deployQueue')
      await enqueueRedeploy(1, 'myapp', 1, 'alice')

      const { logger } = await import('../../logger')
      await vi.waitFor(() => {
        expect(logger.warn).toHaveBeenCalledWith(
          expect.objectContaining({ containerName: 'myapp_local_1' }),
          expect.stringContaining('image confirmed local')
        )
      })
      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ containerName: 'myapp_local_1' }),
        expect.stringContaining('(see docs/errors.md#e009)')
      )

      const staleCall = mockDbChain.set.mock.calls.find(
        call => Object.keys(call[0] as Record<string, unknown>).length === 1 && (call[0] as Record<string, unknown>)['cache_stale'] === 1
      )
      expect(staleCall).toBeUndefined()

      expect(mockDbChain.set).toHaveBeenCalledWith(expect.objectContaining({ status: 'unknown', result_code: 'E009' }))

      // Assertion directe sur la valeur exacte transmise à getResolutionStatus - même
      // gabarit ${ref.repository}:${ref.tag} que le WHERE ci-dessus, site distinct.
      expect(getResolutionStatus).toHaveBeenCalledWith('library/demo-site-portal:latest', 1)
    })
  })

  describe('processJob - reproduction bug "sure-am" (3 services, digests distincts, jamais partagés depuis service[0])', () => {
    it('écrit local_digest ET remote_digest corrects PAR SERVICE après un déploiement réussi', async () => {
      mockEnv.DEPLOY_TIMEOUT_SECONDS = 10

      const { getStacksForEnvironment } = await import('../../services/portainer')
      const { getRemoteDigest } = await import('../../services/registry')

      const servicesBefore = [
        { containerName: 'sure-am_sure_1', image: 'ghcr.io/we-promise/sure:latest', digest: 'sha256:sure-before', state: 'running' },
        { containerName: 'sure-am_postgres_1', image: 'postgres:16-alpine', digest: 'sha256:pg-before', state: 'running' },
        { containerName: 'sure-am_redis_1', image: 'redis:7-alpine', digest: 'sha256:redis-before', state: 'running' },
      ]
      const servicesAfter = [
        { containerName: 'sure-am_sure_1', image: 'ghcr.io/we-promise/sure:latest', digest: 'sha256:sure-after', state: 'running' },
        { containerName: 'sure-am_postgres_1', image: 'postgres:16-alpine', digest: 'sha256:pg-after', state: 'running' },
        { containerName: 'sure-am_redis_1', image: 'redis:7-alpine', digest: 'sha256:redis-after', state: 'running' },
      ]

      const mockGetStacks = getStacksForEnvironment as ReturnType<typeof vi.fn>
      mockGetStacks
        .mockReturnValueOnce(
          Promise.resolve([{ name: 'sure-am', environmentId: 1, portainerStackId: 1, isManaged: true, services: servicesBefore }])
        )
        .mockReturnValue(
          Promise.resolve([{ name: 'sure-am', environmentId: 1, portainerStackId: 1, isManaged: true, services: servicesAfter }])
        )

      const mockGetRemoteDigest = getRemoteDigest as ReturnType<typeof vi.fn>
      mockGetRemoteDigest.mockImplementation(({ image }: { image: string }) => {
        if (image.includes('postgres')) return Promise.resolve({ digest: 'sha256:pg-remote', checkedAt: new Date().toISOString(), fromCache: false })
        if (image.includes('redis')) return Promise.resolve({ digest: 'sha256:redis-remote', checkedAt: new Date().toISOString(), fromCache: false })
        return Promise.resolve({ digest: null, checkedAt: new Date().toISOString(), fromCache: false }) // untracked ghcr.io image
      })

      const { enqueueRedeploy } = await import('../../services/deployQueue')
      await stackNamedInPortainer('sure-am')
      await enqueueRedeploy(1, 'sure-am', 1, 'alice')

      await vi.waitFor(() => {
        const cacheCalls = mockDbChain.set.mock.calls.filter(
          call => 'local_digest' in (call[0] as Record<string, unknown>)
        )
        expect(cacheCalls).toHaveLength(3)
      }, { timeout: 6000 })

      // Services are written sequentially in servicesBefore order (sure, postgres, redis) -
      // zipping by index is safe and avoids depending on internal where()-call bookkeeping.
      const cacheCalls = mockDbChain.set.mock.calls.filter(
        call => 'local_digest' in (call[0] as Record<string, unknown>)
      ) as [Record<string, unknown>][]

      expect(cacheCalls).toHaveLength(3)

      // Untracked ghcr.io service - no remote resolution possible, but its OWN local digest
      // must be written, not one borrowed from another service.
      expect(cacheCalls[0][0]).toMatchObject({
        local_digest: 'sha256:sure-after',
        remote_digest: null,
        cache_stale: 0,
        stale_retry_count: 0,
      })
      expect(cacheCalls[1][0]).toMatchObject({
        local_digest: 'sha256:pg-after',
        remote_digest: 'sha256:pg-remote',
        cache_stale: 0,
        stale_retry_count: 0,
      })
      expect(cacheCalls[2][0]).toMatchObject({
        local_digest: 'sha256:redis-after',
        remote_digest: 'sha256:redis-remote',
        cache_stale: 0,
        stale_retry_count: 0,
      })

      // None of the three per-service writes may have been collapsed into a single shared value
      const distinctLocalDigests = new Set(cacheCalls.map(call => call[0]['local_digest']))
      expect(distinctLocalDigests.size).toBe(3)
      const distinctRemoteDigests = new Set(cacheCalls.map(call => call[0]['remote_digest']))
      expect(distinctRemoteDigests.size).toBe(3) // null, pg-remote, redis-remote
    }, 8000)
  })

  describe('processJob - vérification post-redéploiement pour une image ghcr/gcr/quay', () => {
    it('succès (digest résolu via ociClient) → remote_digest écrit correctement', async () => {
      mockEnv.DEPLOY_TIMEOUT_SECONDS = 10

      const { getStacksForEnvironment } = await import('../../services/portainer')
      const { getRemoteDigest } = await import('../../services/registry')

      const servicesBefore = [
        { containerName: 'myapp_web_1', image: 'ghcr.io/myorg/myapp:latest', digest: 'sha256:before', state: 'running' },
      ]
      const servicesAfter = [
        { containerName: 'myapp_web_1', image: 'ghcr.io/myorg/myapp:latest', digest: 'sha256:after', state: 'running' },
      ]

      const mockGetStacks = getStacksForEnvironment as ReturnType<typeof vi.fn>
      mockGetStacks
        .mockReturnValueOnce(
          Promise.resolve([{ name: 'myapp', environmentId: 1, portainerStackId: 1, isManaged: true, services: servicesBefore }])
        )
        .mockReturnValue(
          Promise.resolve([{ name: 'myapp', environmentId: 1, portainerStackId: 1, isManaged: true, services: servicesAfter }])
        )

      const mockGetRemoteDigest = getRemoteDigest as ReturnType<typeof vi.fn>
      mockGetRemoteDigest.mockResolvedValue({ digest: 'sha256:ghcr-remote', checkedAt: new Date().toISOString(), fromCache: false, fetchFailed: false })

      const { enqueueRedeploy } = await import('../../services/deployQueue')
      await enqueueRedeploy(1, 'myapp', 1, 'alice')

      await vi.waitFor(() => {
        const cacheCall = mockDbChain.set.mock.calls.find(
          call => 'local_digest' in (call[0] as Record<string, unknown>)
        )
        expect(cacheCall).toBeDefined()
      }, { timeout: 6000 })

      const cacheCall = mockDbChain.set.mock.calls.find(
        call => 'local_digest' in (call[0] as Record<string, unknown>)
      ) as [Record<string, unknown>]
      expect(cacheCall[0]).toMatchObject({
        local_digest: 'sha256:after',
        remote_digest: 'sha256:ghcr-remote',
        cache_stale: 0,
        stale_retry_count: 0,
      })
    }, 8000)

    it(
      'registry_error (fetchFailed:true) → cache_stale:0 et digest local écrits, côté distant laissé tel que ' +
        'registry.ts l\'a enregistré (aucun remote_digest: null écrit, même format que le sondage - digestCache.ts)',
      async () => {
        mockEnv.DEPLOY_TIMEOUT_SECONDS = 10

        const { getStacksForEnvironment } = await import('../../services/portainer')
        const { getRemoteDigest } = await import('../../services/registry')

        const servicesBefore = [
          { containerName: 'myapp_web_1', image: 'ghcr.io/myorg/myapp:latest', digest: 'sha256:before', state: 'running' },
        ]
        const servicesAfter = [
          { containerName: 'myapp_web_1', image: 'ghcr.io/myorg/myapp:latest', digest: 'sha256:after', state: 'running' },
        ]

        const mockGetStacks = getStacksForEnvironment as ReturnType<typeof vi.fn>
        mockGetStacks
          .mockReturnValueOnce(
            Promise.resolve([{ name: 'myapp', environmentId: 1, portainerStackId: 1, isManaged: true, services: servicesBefore }])
          )
          .mockReturnValue(
            Promise.resolve([{ name: 'myapp', environmentId: 1, portainerStackId: 1, isManaged: true, services: servicesAfter }])
          )

        const mockGetRemoteDigest = getRemoteDigest as ReturnType<typeof vi.fn>
        mockGetRemoteDigest.mockResolvedValue({ digest: null, checkedAt: new Date().toISOString(), fromCache: false, fetchFailed: true })

        const { enqueueRedeploy } = await import('../../services/deployQueue')
        await enqueueRedeploy(1, 'myapp', 1, 'alice')

        await vi.waitFor(() => {
          const cacheCall = mockDbChain.set.mock.calls.find(
            call => 'local_digest' in (call[0] as Record<string, unknown>)
          )
          expect(cacheCall).toBeDefined()
        }, { timeout: 6000 })

        const cacheCall = mockDbChain.set.mock.calls.find(
          call => 'local_digest' in (call[0] as Record<string, unknown>)
        ) as [Record<string, unknown>]
        expect(cacheCall[0]).toMatchObject({
          local_digest: 'sha256:after',
          local_digest_source: 'manifest',
          cache_stale: 0,
          stale_retry_count: 0,
        })
        expect(cacheCall[0]).not.toHaveProperty('remote_digest')
        expect(cacheCall[0]).not.toHaveProperty('checked_at')
      },
      8000
    )
  })

  describe('processJob - insertHistory (non-régression image_before/image_after)', () => {
    it('résout les digests par nom de stack (pas par référence d\'image) et les transmet à deploy_history', async () => {
      const { getStacksForEnvironment } = await import('../../services/portainer')
      ;(getStacksForEnvironment as ReturnType<typeof vi.fn>)
        .mockReturnValueOnce(
          Promise.resolve([
            {
              name: 'myapp',
              environmentId: 1,
              portainerStackId: 1,
              isManaged: true,
              services: [
                { containerName: 'myapp_web_1', image: 'nginx:latest', digest: 'sha256:before', state: 'running' },
              ],
            },
          ])
        )
        .mockReturnValue(
          Promise.resolve([
            {
              name: 'myapp',
              environmentId: 1,
              portainerStackId: 1,
              isManaged: true,
              services: [
                { containerName: 'myapp_web_1', image: 'nginx:latest', digest: 'sha256:before', state: 'running' },
              ],
            },
          ])
        )

      const { enqueueRedeploy } = await import('../../services/deployQueue')
      await enqueueRedeploy(1, 'myapp', 1, 'alice')

      await vi.waitFor(() => {
        const historyCall = mockDbChain.values.mock.calls.find(
          call => 'image_before' in (call[0] as Record<string, unknown>)
        )
        expect(historyCall).toBeDefined()
      })

      const historyCall = mockDbChain.values.mock.calls.find(
        call => 'image_before' in (call[0] as Record<string, unknown>)
      )
      expect(historyCall?.[0]).toMatchObject({
        stack_name: 'myapp',
        environment: 'Prod',
        status: 'success',
        actor: 'alice',
      })
    })
  })

  describe('lancements sans attente - une erreur ne doit jamais arrêter le processus', () => {
    it('panne SQLite avant le try de processJob (countRunning) → journalisée, aucune promesse rejetée non gérée', async () => {
      const { db } = await import('../../db/client')
      // 1re lecture de deploy_jobs = garde d'enqueueRedeploy (aucun job actif), 2e = countRunning qui lève. Compté par
      // table : une lecture d'une autre table (tâche de fond d'un test précédent) ne décale rien.
      const selectFrom = vi.mocked(db.selectFrom)
      const defaultSelectFrom = selectFrom.getMockImplementation()
      if (defaultSelectFrom === undefined) throw new Error('selectFrom mock without implementation')
      let deployJobsReads = 0
      selectFrom.mockImplementation(table => {
        if (table === 'deploy_jobs' && ++deployJobsReads === 2) throw new Error('SQLITE_BUSY: database is locked')
        return defaultSelectFrom(table)
      })
      const { enqueueRedeploy } = await import('../../services/deployQueue')

      try {
        await enqueueRedeploy(1, 'myapp', 1, 'alice')

        const { logger } = await import('../../logger')
        await vi.waitFor(() => {
          expect(logger.error).toHaveBeenCalledWith(
            expect.objectContaining({ stackName: 'myapp', err: 'SQLITE_BUSY: database is locked' }),
            'Deploy job crashed outside its error handling'
          )
        })
      } finally {
        selectFrom.mockImplementation(defaultSelectFrom)
      }
    })

    it("rafraîchissement du cache en échec après un succès → journalisé, le job reste 'success'", async () => {
      const { getEnvironmentPlatform } = await import('../../services/portainer')
      ;(getEnvironmentPlatform as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('SQLITE_IOERR'))
      const { enqueueRedeploy } = await import('../../services/deployQueue')

      await enqueueRedeploy(1, 'myapp', 1, 'alice')

      const { logger } = await import('../../logger')
      await vi.waitFor(() => {
        expect(logger.warn).toHaveBeenCalledWith(
          expect.objectContaining({ stackName: 'myapp', err: 'SQLITE_IOERR' }),
          'Image cache refresh after the hoist failed - job result left untouched'
        )
      })
      expect(mockDbChain.set).toHaveBeenCalledWith(expect.objectContaining({ status: 'success' }))
      expect(mockDbChain.set.mock.calls.some(call => ['error', 'unknown'].includes(String((call[0] as Record<string, unknown>)['status'])))).toBe(false)
    })
  })

  describe('processJob - état Portainer non « ok » au démarrage du job', () => {
    it.each([
      { portainerStatus: 'unreachable', code: 'E001' },
      { portainerStatus: 'auth_failed', code: 'E002' },
      { portainerStatus: 'too_old', code: 'E003' },
    ] as const)('$portainerStatus → job en erreur ($code), aucun appel vers Portainer', async ({ portainerStatus, code }) => {
      const { getHoistBlocker } = await import('../../services/portainerStatus')
      ;(getHoistBlocker as ReturnType<typeof vi.fn>).mockReturnValueOnce({ portainerStatus, code })
      const { redeployStack, getStacksForEnvironment } = await import('../../services/portainer')
      const { enqueueRedeploy } = await import('../../services/deployQueue')
      await enqueueRedeploy(1, 'myapp', 1, 'alice')

      await vi.waitFor(() => {
        expect(mockDbChain.set).toHaveBeenCalledWith(expect.objectContaining({
          status: 'error',
          error_message: expect.stringContaining(`docs/errors.md#${code.toLowerCase()}`),
        }))
      })
      expect(getStacksForEnvironment).not.toHaveBeenCalled()
      expect(redeployStack).not.toHaveBeenCalled()
    })
  })

  describe('processJob - notification ntfy de fin de déploiement', () => {
    it('succès → sendDeployNotification({ stackName, status: success }) après l\'écriture du statut', async () => {
      const { sendDeployNotification } = await import('../../services/ntfy')
      const { enqueueRedeploy } = await import('../../services/deployQueue')
      await enqueueRedeploy(1, 'myapp', 1, 'alice')

      await vi.waitFor(() => {
        expect(sendDeployNotification).toHaveBeenCalledWith({ stackName: 'myapp', status: 'success' })
      })
      // Écriture qui clôt le PUT (verifying, l'ancien 'success' + verifying = 1).
      const successWrite = mockDbChain.set.mock.invocationCallOrder[
        mockDbChain.set.mock.calls.findIndex(call => (call[0] as Record<string, unknown>)['status'] === 'verifying')
      ]
      const notifyCall = (sendDeployNotification as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0]
      expect(successWrite).toBeLessThan(notifyCall)
    })

    it('échec du PUT Portainer → sendDeployNotification({ stackName, status: error })', async () => {
      const { redeployStack } = await import('../../services/portainer')
      ;(redeployStack as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('PORTAINER_HTTP_ERROR_502'))
      const { sendDeployNotification } = await import('../../services/ntfy')
      const { enqueueRedeploy } = await import('../../services/deployQueue')
      await enqueueRedeploy(1, 'myapp', 1, 'alice')

      await vi.waitFor(() => {
        expect(sendDeployNotification).toHaveBeenCalledWith({ stackName: 'myapp', status: 'error' })
      })
      expect(sendDeployNotification).not.toHaveBeenCalledWith(expect.objectContaining({ status: 'success' }))
    })

    it('un envoi ntfy bloqué ne retarde ni ne fait échouer le job', async () => {
      const { sendDeployNotification } = await import('../../services/ntfy')
      ;(sendDeployNotification as ReturnType<typeof vi.fn>).mockReturnValueOnce(new Promise<void>(() => { /* never settles */ }))
      const { enqueueRedeploy } = await import('../../services/deployQueue')
      await enqueueRedeploy(1, 'myapp', 1, 'alice')

      const { logger } = await import('../../logger')
      await vi.waitFor(() => {
        expect(logger.info).toHaveBeenCalledWith(
          expect.objectContaining({ stackName: 'myapp', result: 'success' }),
          'Deploy job finished'
        )
      })
      expect(mockDbChain.set.mock.calls.some(call => (call[0] as Record<string, unknown>)['status'] === 'error')).toBe(false)
    })
  })

  describe('processJob - fin du job : écritures, historique et notification une seule fois', () => {
    const before = [{ containerId: 'c-web-old', containerName: 'myapp_web_1', image: 'nginx:latest', imageId: 'sha256:img-old', digest: 'sha256:old', state: 'running' }]
    const after = [{ containerId: 'c-web-new', containerName: 'myapp_web_1', image: 'nginx:latest', imageId: 'sha256:img-new', digest: 'sha256:new', state: 'running' }]

    async function stacksBeforeThenAfter(): Promise<void> {
      const { getStacksForEnvironment } = await import('../../services/portainer')
      const asStack = (services: typeof before) => [{ name: 'myapp', environmentId: 1, portainerStackId: 1, isManaged: true, services }]
      ;(getStacksForEnvironment as ReturnType<typeof vi.fn>)
        .mockResolvedValueOnce(asStack(before))
        .mockResolvedValue(asStack(after))
    }

    it('succès : deploy_jobs écrit six fois (running, avant le PUT, deploying, verifying, success, réservation de la notification), success écrit une seule fois', async () => {
      await stacksBeforeThenAfter()
      const { enqueueRedeploy } = await import('../../services/deployQueue')
      await enqueueRedeploy(1, 'myapp', 1, 'alice')

      await vi.waitFor(() => {
        expect(mockDbChain.set).toHaveBeenCalledWith(expect.objectContaining({ status: 'success', result_code: null, finished_at: expect.any(String) }))
      })

      const { db } = await import('../../db/client')
      const deployJobsUpdateCount = (db.updateTable as ReturnType<typeof vi.fn>).mock.calls.filter(call => call[0] === 'deploy_jobs').length
      expect(deployJobsUpdateCount).toBe(6)
      const statuses = mockDbChain.set.mock.calls.map(call => (call[0] as Record<string, unknown>)['status']).filter(Boolean)
      expect(statuses).toEqual(['running', 'deploying', 'verifying', 'success'])
      expect(mockDbChain.set.mock.calls.filter(call => 'notified_at' in (call[0] as Record<string, unknown>))).toHaveLength(1)
    })

    it('historique inséré une seule fois, à la fin, avec job_id, image_before et image_after du dernier relevé', async () => {
      await stacksBeforeThenAfter()
      const { enqueueRedeploy } = await import('../../services/deployQueue')
      const { jobId } = await enqueueRedeploy(1, 'myapp', 1, 'alice')

      await vi.waitFor(() => {
        expect(mockDbChain.values.mock.calls.some(call => 'image_before' in (call[0] as Record<string, unknown>))).toBe(true)
      })

      const historyInserts = mockDbChain.values.mock.calls.filter(call => 'image_before' in (call[0] as Record<string, unknown>))
      expect(historyInserts).toHaveLength(1)
      expect(historyInserts[0]?.[0]).toMatchObject({ job_id: jobId, status: 'success', image_before: 'sha256:old', image_after: 'sha256:new', result_code: null })
      const { db } = await import('../../db/client')
      expect(db.updateTable).not.toHaveBeenCalledWith('deploy_history')
    })

    it('résultat par service (deploy_job_services) écrit d\'après le dernier relevé : conteneur recréé, non attendu → recreated', async () => {
      await stacksBeforeThenAfter()
      const { enqueueRedeploy } = await import('../../services/deployQueue')
      await enqueueRedeploy(1, 'myapp', 1, 'alice')

      await vi.waitFor(() => {
        expect(mockDbChain.set).toHaveBeenCalledWith({ container_id_after: 'c-web-new', image_id_after: 'sha256:img-new', outcome: 'recreated' })
      })
      const { db } = await import('../../db/client')
      expect(db.updateTable).toHaveBeenCalledWith('deploy_job_services')
    })
  })
  describe('phase verifying à son échéance - résolution dangling via compose file (E009)', () => {
    beforeEach(() => {
      snapshotCache.row = KNOWN_UPDATE
    })

    it("resolutionStatus !== 'local' + resolveEffectiveImageRef résout → insertInto(...).onConflict(...) sur effectiveKey (pas updateTable), local_digest = digest dangling connu, remote_digest mocké, cache_stale: 0", async () => {
      const { getStacksForEnvironment } = await import('../../services/portainer')
      const { getResolutionStatus, getRemoteDigest } = await import('../../services/registry')
      const { resolveEffectiveImageRef } = await import('../../services/composeResolver')
      const { db } = await import('../../db/client')

      ;(getResolutionStatus as ReturnType<typeof vi.fn>).mockResolvedValueOnce(null)

      const servicesBefore = [
        { containerName: 'app_web_1', image: 'myorg/web:latest', imageId: 'sha256:imgid-web', digest: 'sha256:dangling-known', state: 'running', composeService: 'web' },
      ]

      ;(getStacksForEnvironment as ReturnType<typeof vi.fn>).mockReturnValue(
        Promise.resolve([{ name: 'app', environmentId: 1, portainerStackId: 1, isManaged: true, services: servicesBefore }])
      )

      const effectiveRef = normalizeImageRef('myorg/web:latest')
      ;(resolveEffectiveImageRef as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
        image: 'myorg/web:latest',
        ref: effectiveRef,
        resolutionAttempted: true,
        resolved: true,
      })
      ;(getRemoteDigest as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
        digest: 'sha256:remote-resolved', checkedAt: new Date().toISOString(), fromCache: false, fetchFailed: false,
      })

      const { enqueueRedeploy } = await import('../../services/deployQueue')
      await stackNamedInPortainer('app')
      await enqueueRedeploy(1, 'app', 1, 'alice')

      const effectiveKey = cacheKeyFor(effectiveRef)

      await vi.waitFor(() => {
        const cacheCall = mockDbChain.values.mock.calls.find(
          call => (call[0] as Record<string, unknown>)['remote_digest'] === 'sha256:remote-resolved'
        )
        expect(cacheCall).toBeDefined()
      })

      const cacheCall = mockDbChain.values.mock.calls.find(
        call => (call[0] as Record<string, unknown>)['remote_digest'] === 'sha256:remote-resolved'
      ) as [Record<string, unknown>]
      expect(cacheCall[0]).toMatchObject({
        image_name: effectiveKey,
        environment_id: 1,
        local_digest: 'sha256:dangling-known',
        remote_digest: 'sha256:remote-resolved',
        cache_stale: 0,
      })

      // insertInto(...).onConflict(...), not updateTable - effectiveKey is newly-derived by
      // resolution, so a plain updateTable would silently no-op on a row that may not exist
      // yet (first redeploy of a never-scanned stack). db.insertInto/db.updateTable are
      // distinct spies sharing the same fluent mockDbChain, so both are directly checkable.
      const insertCallsForCache = (db.insertInto as ReturnType<typeof vi.fn>).mock.calls.filter(
        call => call[0] === 'image_digest_cache'
      )
      expect(insertCallsForCache.length).toBeGreaterThan(0)

      const updateCallsForCache = (db.updateTable as ReturnType<typeof vi.fn>).mock.calls.filter(
        call => call[0] === 'image_digest_cache'
      )
      expect(updateCallsForCache).toHaveLength(0)

      const { logger } = await import('../../logger')
      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ containerName: 'app_web_1' }),
        expect.stringContaining('(see docs/errors.md#e009)')
      )
    })

    it('resolutionAttempted true, resolved false → setResolutionStatus(effectiveKey, environmentId, \'unresolved\', \'local\'), aucun update cache_stale sur normalizedKey', async () => {
      const { getStacksForEnvironment } = await import('../../services/portainer')
      const { getResolutionStatus, setResolutionStatus } = await import('../../services/registry')
      const { resolveEffectiveImageRef } = await import('../../services/composeResolver')

      ;(getResolutionStatus as ReturnType<typeof vi.fn>).mockResolvedValueOnce(null)

      const servicesBefore = [
        { containerName: 'app_web_1', image: 'sha256:dangling456', imageId: 'sha256:imgid-web', digest: 'sha256:dangling456', state: 'running', composeService: 'web' },
      ]

      ;(getStacksForEnvironment as ReturnType<typeof vi.fn>).mockReturnValue(
        Promise.resolve([{ name: 'app', environmentId: 1, portainerStackId: 1, isManaged: true, services: servicesBefore }])
      )

      const attemptedRef = normalizeImageRef('sha256:dangling456')
      ;(resolveEffectiveImageRef as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
        image: 'sha256:dangling456',
        ref: attemptedRef,
        resolutionAttempted: true,
        resolved: false,
      })

      const { enqueueRedeploy } = await import('../../services/deployQueue')
      await stackNamedInPortainer('app')
      await enqueueRedeploy(1, 'app', 1, 'alice')

      const effectiveKey = cacheKeyFor(attemptedRef)

      await vi.waitFor(() => {
        expect(setResolutionStatus).toHaveBeenCalledWith(effectiveKey, 1, 'unresolved', 'local')
      })

      // No cache_stale marking must happen for this service - its identity just changed,
      // marking the OLD key stale would be pointless (see composeResolver-based rewrite).
      const staleCall = mockDbChain.set.mock.calls.find(
        call => (call[0] as Record<string, unknown>)['cache_stale'] === 1
      )
      expect(staleCall).toBeUndefined()

      const { logger } = await import('../../logger')
      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ containerName: 'app_web_1' }),
        expect.stringContaining('(see docs/errors.md#e009)')
      )
    })

    it('resolutionAttempted false (ex. composeService absent) → comportement inchangé, cache_stale: 1 sur normalizedKey', async () => {
      const { getStacksForEnvironment } = await import('../../services/portainer')
      const { getResolutionStatus } = await import('../../services/registry')
      const { resolveEffectiveImageRef } = await import('../../services/composeResolver')

      ;(getResolutionStatus as ReturnType<typeof vi.fn>).mockResolvedValueOnce(null)

      const servicesBefore = [
        { containerName: 'app_web_1', image: 'nginx:latest', digest: 'sha256:same', state: 'running' },
        // composeService intentionally absent
      ]

      ;(getStacksForEnvironment as ReturnType<typeof vi.fn>).mockReturnValue(
        Promise.resolve([{ name: 'app', environmentId: 1, portainerStackId: 1, isManaged: true, services: servicesBefore }])
      )

      ;(resolveEffectiveImageRef as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
        image: 'nginx:latest',
        ref: normalizeImageRef('nginx:latest'),
        resolutionAttempted: false,
        resolved: false,
      })

      const { enqueueRedeploy } = await import('../../services/deployQueue')
      await stackNamedInPortainer('app')
      await enqueueRedeploy(1, 'app', 1, 'alice')

      await vi.waitFor(() => {
        const staleCall = mockDbChain.set.mock.calls.find(
          call => (call[0] as Record<string, unknown>)['cache_stale'] === 1
        )
        expect(staleCall).toBeDefined()
      })

      expect(mockDbChain.where).toHaveBeenCalledWith('image_name', '=', 'library/nginx:latest')
    })

    it("resolutionStatus === 'local' → resolveEffectiveImageRef n'est PAS appelé (court-circuit préservé)", async () => {
      const { getStacksForEnvironment } = await import('../../services/portainer')
      const { getResolutionStatus } = await import('../../services/registry')
      const { resolveEffectiveImageRef } = await import('../../services/composeResolver')
      const mockResolveEffectiveImageRef = resolveEffectiveImageRef as ReturnType<typeof vi.fn>

      ;(getResolutionStatus as ReturnType<typeof vi.fn>).mockResolvedValueOnce('local')

      const servicesBefore = [
        { containerName: 'app_local_1', image: 'demo-site-portal:latest', imageId: 'sha256:local1', digest: 'sha256:same', state: 'running' },
      ]

      ;(getStacksForEnvironment as ReturnType<typeof vi.fn>).mockReturnValue(
        Promise.resolve([{ name: 'app', environmentId: 1, portainerStackId: 1, isManaged: true, services: servicesBefore }])
      )

      const { enqueueRedeploy } = await import('../../services/deployQueue')
      await stackNamedInPortainer('app')
      await enqueueRedeploy(1, 'app', 1, 'alice')

      const { logger } = await import('../../logger')
      await vi.waitFor(() => {
        expect(logger.warn).toHaveBeenCalledWith(
          expect.objectContaining({ containerName: 'app_local_1' }),
          expect.stringContaining('image confirmed local')
        )
      })

      expect(mockResolveEffectiveImageRef).not.toHaveBeenCalled()
    })
  })

})
