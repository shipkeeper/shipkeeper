import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../../logger', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
  },
}))

vi.mock('../../services/registry', () => ({
  getRemoteDigest: vi.fn(),
}))

// findCurrentService (staleRecheck.ts) re-resolves the raw image + imageId for a cached
// entry via getStacksForEnvironment - provide one service per image_name used across
// these tests so it can find a match.
vi.mock('../../services/portainer', () => ({
  getEnvironmentPlatform: vi.fn().mockReturnValue(Promise.resolve({ architecture: 'amd64', os: 'linux' })),
  getStacksForEnvironment: vi.fn().mockReturnValue(Promise.resolve([
    {
      name: 'stack',
      environmentId: 1,
      portainerStackId: 1,
      isManaged: true,
      services: [
        { containerName: 'web', image: 'nginx:latest', imageId: 'sha256:web1', digest: null, state: 'running' },
        { containerName: 'sure', image: 'ghcr.io/we-promise/sure:latest', imageId: 'sha256:sure1', digest: null, state: 'running' },
      ],
    },
  ])),
}))

vi.mock('node-cron', () => {
  const schedule = vi.fn().mockReturnValue({ stop: vi.fn() })
  const validate = vi.fn().mockReturnValue(true)
  return { default: { schedule, validate } }
})

const mockDbChain = {
  select: vi.fn(),
  set: vi.fn(),
  where: vi.fn(),
  values: vi.fn(),
  onConflict: vi.fn(),
  execute: vi.fn().mockResolvedValue([]),
  executeTakeFirst: vi.fn().mockResolvedValue(null),
}

Object.keys(mockDbChain).forEach(key => {
  if (key !== 'execute' && key !== 'executeTakeFirst' && key !== 'onConflict') {
    const method = mockDbChain[key as keyof typeof mockDbChain]
    method.mockReturnValue(mockDbChain)
  }
})

// Ligne de comparaison écrite par digestCache.ts (insertInto…onConflict.doUpdateSet) : les champs
// mis à jour arrivent dans le même mockDbChain.set que les updateTable(…).set(…) de staleRecheck.ts.
mockDbChain.onConflict.mockImplementation((build: (oc: { columns: () => { doUpdateSet: typeof mockDbChain.set } }) => unknown) => {
  build({ columns: () => ({ doUpdateSet: mockDbChain.set }) })
  return mockDbChain
})

const mockGetPreference = vi.fn().mockResolvedValue(null)

vi.mock('../../db/client', () => ({
  db: {
    selectFrom: vi.fn().mockReturnValue(mockDbChain),
    updateTable: vi.fn().mockReturnValue(mockDbChain),
    insertInto: vi.fn().mockReturnValue(mockDbChain),
  },
  getPreference: mockGetPreference,
}))

describe('staleRecheck service', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    Object.keys(mockDbChain).forEach(key => {
      if (key !== 'execute' && key !== 'executeTakeFirst' && key !== 'onConflict') {
        const method = mockDbChain[key as keyof typeof mockDbChain]
        method.mockReturnValue(mockDbChain)
      }
    })
    mockDbChain.execute.mockResolvedValue([])
    mockDbChain.executeTakeFirst.mockResolvedValue(null)
    mockGetPreference.mockResolvedValue(null)
  })

  describe('getStaleRetryMaxAttempts', () => {
    it('retourne 12 par défaut si aucune préférence enregistrée', async () => {
      mockGetPreference.mockResolvedValue(null)

      const { getStaleRetryMaxAttempts } = await import('../../services/staleRecheck')
      expect(await getStaleRetryMaxAttempts()).toBe(12)
    })

    it('retourne la valeur configurée via Paramètres (preferences)', async () => {
      mockGetPreference.mockResolvedValue('20')

      const { getStaleRetryMaxAttempts } = await import('../../services/staleRecheck')
      expect(await getStaleRetryMaxAttempts()).toBe(20)
    })
  })

  describe('recheckEntry', () => {
    it('résout une entrée : remote_digest écrit, cache_stale et stale_retry_count remis à 0', async () => {
      const { getRemoteDigest } = await import('../../services/registry')
      ;(getRemoteDigest as ReturnType<typeof vi.fn>).mockReturnValue(
        Promise.resolve({ digest: 'sha256:resolved', checkedAt: new Date().toISOString(), fromCache: false, fetchFailed: false })
      )

      const { recheckEntry } = await import('../../services/staleRecheck')
      const outcome = await recheckEntry('library/nginx:latest', 1)

      expect(outcome.resolved).toBe(true)
      expect(mockDbChain.set).toHaveBeenCalledWith(
        expect.objectContaining({
          remote_digest: 'sha256:resolved',
          cache_stale: 0,
          stale_retry_count: 0,
        })
      )
    })

    it('incrémente stale_retry_count en cas d\'échec, sans logguer avant le seuil', async () => {
      mockDbChain.executeTakeFirst.mockResolvedValue({ stale_retry_count: 3 })
      const { getRemoteDigest } = await import('../../services/registry')
      ;(getRemoteDigest as ReturnType<typeof vi.fn>).mockReturnValue(
        Promise.resolve({ digest: null, checkedAt: new Date().toISOString(), fromCache: false, fetchFailed: true })
      )

      const { recheckEntry } = await import('../../services/staleRecheck')
      const outcome = await recheckEntry('ghcr.io/we-promise/sure:latest', 1)

      expect(outcome.resolved).toBe(false)
      expect(mockDbChain.set).toHaveBeenCalledWith({ stale_retry_count: 4 })
      const { logger } = await import('../../logger')
      expect(logger.warn).not.toHaveBeenCalled()
    })

    it('registre non supporté (fetchFailed: false, digest: null) - se règle immédiatement, ne consomme aucune tentative', async () => {
      mockDbChain.executeTakeFirst.mockResolvedValue({ stale_retry_count: 3 })
      const { getRemoteDigest } = await import('../../services/registry')
      ;(getRemoteDigest as ReturnType<typeof vi.fn>).mockReturnValue(
        Promise.resolve({ digest: null, checkedAt: new Date().toISOString(), fromCache: false, fetchFailed: false })
      )

      const { recheckEntry } = await import('../../services/staleRecheck')
      const outcome = await recheckEntry('ghcr.io/we-promise/sure:latest', 1)

      expect(outcome.resolved).toBe(true)
      expect(mockDbChain.set).toHaveBeenCalledWith(
        expect.objectContaining({ cache_stale: 0, stale_retry_count: 0 })
      )
      expect(mockDbChain.set).not.toHaveBeenCalledWith(
        expect.objectContaining({ stale_retry_count: 4 })
      )
      const { logger } = await import('../../logger')
      expect(logger.warn).not.toHaveBeenCalled()
    })

    it('registre non supporté déjà proche du seuil - se règle quand même immédiatement, jamais staleRetryExhausted', async () => {
      mockGetPreference.mockResolvedValue('12')
      mockDbChain.executeTakeFirst.mockResolvedValue({ stale_retry_count: 11 })
      const { getRemoteDigest } = await import('../../services/registry')
      ;(getRemoteDigest as ReturnType<typeof vi.fn>).mockReturnValue(
        Promise.resolve({ digest: null, checkedAt: new Date().toISOString(), fromCache: false, fetchFailed: false })
      )

      const { recheckEntry } = await import('../../services/staleRecheck')
      const outcome = await recheckEntry('ghcr.io/we-promise/sure:latest', 1)

      expect(outcome.resolved).toBe(true)
      expect(mockDbChain.set).toHaveBeenCalledWith(
        expect.objectContaining({ cache_stale: 0, stale_retry_count: 0 })
      )
      const { logger } = await import('../../logger')
      expect(logger.warn).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.stringContaining('Giving up')
      )
    })

    // Avant 2026-11-08 : la liste vide passait pour « conteneur retiré » et brûlait le budget jusqu'à
    // « Ancre perdue » pendant une panne Portainer.
    it('Portainer illisible (StacksReadError) → non résolu, budget intact, registre jamais appelé', async () => {
      mockDbChain.executeTakeFirst.mockResolvedValue({ stale_retry_count: 3 })
      const { getStacksForEnvironment } = await import('../../services/portainer')
      const { StacksReadError } = await import('../../lib/stacksReadError')
      ;(getStacksForEnvironment as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new StacksReadError(1, 'fetch failed'))
      const { getRemoteDigest } = await import('../../services/registry')

      const { recheckEntry } = await import('../../services/staleRecheck')
      const outcome = await recheckEntry('ghcr.io/we-promise/sure:latest', 1)

      expect(outcome.resolved).toBe(false)
      expect(mockDbChain.set).not.toHaveBeenCalled()
      expect(getRemoteDigest).not.toHaveBeenCalled()
    })

    it('countsTowardBudget: false (clic manuel) - un échec n\'incrémente PAS stale_retry_count et ne logge pas', async () => {
      mockDbChain.executeTakeFirst.mockResolvedValue({ stale_retry_count: 11 })
      const { getRemoteDigest } = await import('../../services/registry')
      ;(getRemoteDigest as ReturnType<typeof vi.fn>).mockReturnValue(
        Promise.resolve({ digest: null, checkedAt: new Date().toISOString(), fromCache: false, fetchFailed: true })
      )

      const { recheckEntry } = await import('../../services/staleRecheck')
      const outcome = await recheckEntry('ghcr.io/we-promise/sure:latest', 1, { countsTowardBudget: false })

      expect(outcome.resolved).toBe(false)
      expect(mockDbChain.set).not.toHaveBeenCalled()
      const { logger } = await import('../../logger')
      expect(logger.warn).not.toHaveBeenCalled()
    })

    it('countsTowardBudget: false (clic manuel) - un succès remet quand même stale_retry_count à 0', async () => {
      const { getRemoteDigest } = await import('../../services/registry')
      ;(getRemoteDigest as ReturnType<typeof vi.fn>).mockReturnValue(
        Promise.resolve({ digest: 'sha256:resolved', checkedAt: new Date().toISOString(), fromCache: false, fetchFailed: false })
      )

      const { recheckEntry } = await import('../../services/staleRecheck')
      const outcome = await recheckEntry('library/nginx:latest', 1, { countsTowardBudget: false })

      expect(outcome.resolved).toBe(true)
      expect(mockDbChain.set).toHaveBeenCalledWith(
        expect.objectContaining({ cache_stale: 0, stale_retry_count: 0 })
      )
    })

    it('logge un WARN une seule fois exactement au seuil configuré', async () => {
      mockGetPreference.mockResolvedValue('12')
      mockDbChain.executeTakeFirst.mockResolvedValue({ stale_retry_count: 11 })
      const { getRemoteDigest } = await import('../../services/registry')
      ;(getRemoteDigest as ReturnType<typeof vi.fn>).mockReturnValue(
        Promise.resolve({ digest: null, checkedAt: new Date().toISOString(), fromCache: false, fetchFailed: true })
      )

      const { recheckEntry } = await import('../../services/staleRecheck')
      await recheckEntry('ghcr.io/we-promise/sure:latest', 1)

      expect(mockDbChain.set).toHaveBeenCalledWith({ stale_retry_count: 12 })
      const { logger } = await import('../../logger')
      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ image: 'ghcr.io/we-promise/sure:latest', attempts: 12 }),
        expect.stringContaining('Giving up')
      )
    })

    it('ne re-logge pas indéfiniment lors de tentatives manuelles répétées au-delà du seuil', async () => {
      mockGetPreference.mockResolvedValue('12')
      mockDbChain.executeTakeFirst.mockResolvedValue({ stale_retry_count: 15 })
      const { getRemoteDigest } = await import('../../services/registry')
      ;(getRemoteDigest as ReturnType<typeof vi.fn>).mockReturnValue(
        Promise.resolve({ digest: null, checkedAt: new Date().toISOString(), fromCache: false, fetchFailed: true })
      )

      const { recheckEntry } = await import('../../services/staleRecheck')
      await recheckEntry('ghcr.io/we-promise/sure:latest', 1)

      const { logger } = await import('../../logger')
      expect(logger.warn).not.toHaveBeenCalled()
    })
  })

  describe('recheckEntry - findCurrentService (résolution du container courant)', () => {
    it('cas nominal : résout le container via getStacksForEnvironment et transmet image/imageId/environmentId/platform corrects à getRemoteDigest', async () => {
      const { getRemoteDigest } = await import('../../services/registry')
      const mockGetRemoteDigest = getRemoteDigest as ReturnType<typeof vi.fn>
      mockGetRemoteDigest.mockResolvedValue(
        { digest: 'sha256:resolved', checkedAt: new Date().toISOString(), fromCache: false, fetchFailed: false }
      )

      const { recheckEntry } = await import('../../services/staleRecheck')
      await recheckEntry('library/nginx:latest', 1)

      // 'library/nginx:latest' matches the 'nginx:latest' fixture service registered in the
      // module-level getStacksForEnvironment mock (containerName: 'web', imageId: 'sha256:web1').
      expect(mockGetRemoteDigest).toHaveBeenCalledWith({
        image: 'nginx:latest',
        environmentId: 1,
        imageId: 'sha256:web1',
        platform: { architecture: 'amd64', os: 'linux' },
        forceRefresh: true,
      })
    })

    it('container introuvable (renommé/supprimé) → log WARN explicite, pas de skip muet, traité comme une tentative échouée normale (incrémente stale_retry_count)', async () => {
      const { getStacksForEnvironment } = await import('../../services/portainer')
      const mockGetStacks = getStacksForEnvironment as ReturnType<typeof vi.fn>
      mockGetStacks.mockReturnValueOnce(Promise.resolve([]))

      mockDbChain.executeTakeFirst.mockResolvedValue({ stale_retry_count: 3 })

      const { getRemoteDigest } = await import('../../services/registry')
      const mockGetRemoteDigest = getRemoteDigest as ReturnType<typeof vi.fn>

      const { recheckEntry } = await import('../../services/staleRecheck')
      const outcome = await recheckEntry('library/nginx:latest', 1)

      expect(outcome.resolved).toBe(false)
      expect(mockGetRemoteDigest).not.toHaveBeenCalled()

      const { logger } = await import('../../logger')
      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ image: 'library/nginx:latest', environmentId: 1 }),
        expect.stringContaining('Could not resolve current container')
      )

      // Not a silent skip: it still participates in the normal retry/give-up budget.
      expect(mockDbChain.set).toHaveBeenCalledWith({ stale_retry_count: 4 })
    })

    // Stack hors Portainer (badge « Non surveillée ») : jamais comparée, donc jamais d'appel registre pour elle, même si
    // une ancienne ligne de cache correspond encore à son image (sondage interrompu avant la purge des orphelines).
    it('stack hors Portainer seule à porter l\'image → conteneur introuvable, registre jamais appelé', async () => {
      const { getStacksForEnvironment } = await import('../../services/portainer')
      ;(getStacksForEnvironment as ReturnType<typeof vi.fn>).mockReturnValueOnce(Promise.resolve([
        {
          name: 'project-home', environmentId: 1, portainerStackId: null, isManaged: false,
          services: [{ containerName: 'portal', image: 'nginx:latest', imageId: 'sha256:portal1', digest: null, state: 'running' }],
        },
      ]))
      mockDbChain.executeTakeFirst.mockResolvedValue({ stale_retry_count: 0 })

      const { getRemoteDigest } = await import('../../services/registry')
      const { recheckEntry } = await import('../../services/staleRecheck')
      const outcome = await recheckEntry('library/nginx:latest', 1)

      expect(outcome.resolved).toBe(false)
      expect(getRemoteDigest).not.toHaveBeenCalled()
    })

    it('même image dans une stack hors Portainer listée en premier et dans une stack gérée → le conteneur de la stack gérée est retenu', async () => {
      const { getStacksForEnvironment } = await import('../../services/portainer')
      ;(getStacksForEnvironment as ReturnType<typeof vi.fn>).mockReturnValueOnce(Promise.resolve([
        {
          name: 'project-home', environmentId: 1, portainerStackId: null, isManaged: false,
          services: [{ containerName: 'portal', image: 'nginx:latest', imageId: 'sha256:portal1', digest: null, state: 'running' }],
        },
        {
          name: 'stack', environmentId: 1, portainerStackId: 1, isManaged: true,
          services: [{ containerName: 'web', image: 'nginx:latest', imageId: 'sha256:web1', digest: null, state: 'running' }],
        },
      ]))
      const { getRemoteDigest } = await import('../../services/registry')
      ;(getRemoteDigest as ReturnType<typeof vi.fn>).mockResolvedValue(
        { digest: 'sha256:resolved', checkedAt: new Date().toISOString(), fromCache: false, fetchFailed: false }
      )

      const { recheckEntry } = await import('../../services/staleRecheck')
      await recheckEntry('library/nginx:latest', 1)

      expect(getRemoteDigest).toHaveBeenCalledTimes(1)
      expect(getRemoteDigest).toHaveBeenCalledWith(expect.objectContaining({ image: 'nginx:latest', imageId: 'sha256:web1' }))
    })

    it("resolution_status: 'local' déjà en cache → aucun appel à getStacksForEnvironment ni getRemoteDigest, cache_stale et stale_retry_count remis à 0 directement", async () => {
      mockDbChain.executeTakeFirst.mockResolvedValue({ resolution_status: 'local' })

      const { getStacksForEnvironment } = await import('../../services/portainer')
      const { getRemoteDigest } = await import('../../services/registry')
      const mockGetStacks = getStacksForEnvironment as ReturnType<typeof vi.fn>
      const mockGetRemoteDigest = getRemoteDigest as ReturnType<typeof vi.fn>

      const { recheckEntry } = await import('../../services/staleRecheck')
      const outcome = await recheckEntry('library/demo-site-portal:latest', 1)

      expect(outcome.resolved).toBe(true)
      expect(mockGetStacks).not.toHaveBeenCalled()
      expect(mockGetRemoteDigest).not.toHaveBeenCalled()
      expect(mockDbChain.set).toHaveBeenCalledWith({ cache_stale: 0, stale_retry_count: 0 })
    })

    it("resolution_status: 'registry_error' déjà en cache → court-circuit isolé, aucun appel à getStacksForEnvironment ni getRemoteDigest, cache_stale et stale_retry_count remis à 0, resolved:true", async () => {
      mockDbChain.executeTakeFirst.mockResolvedValue({ resolution_status: 'registry_error', stale_retry_count: 2 })

      const { getStacksForEnvironment } = await import('../../services/portainer')
      const { getRemoteDigest } = await import('../../services/registry')
      const mockGetStacks = getStacksForEnvironment as ReturnType<typeof vi.fn>
      const mockGetRemoteDigest = getRemoteDigest as ReturnType<typeof vi.fn>

      const { recheckEntry } = await import('../../services/staleRecheck')
      const outcome = await recheckEntry('ghcr.io/we-promise/sure:latest', 1)

      expect(outcome.resolved).toBe(true)
      expect(mockGetStacks).not.toHaveBeenCalled()
      expect(mockGetRemoteDigest).not.toHaveBeenCalled()
      expect(mockDbChain.set).toHaveBeenCalledWith({ cache_stale: 0, stale_retry_count: 0 })
    })

    // Régression (chantier config.digest, host-c/overlay2) : une ligne cache_stale=1 posée
    // par deployQueue.ts après un redéploiement, combinée à resolution_status=
    // 'local_digest_unavailable' (routes/stacks.ts), restait éligible à ce cron toutes les
    // 5 minutes alors qu'aucun retry réseau ne peut débloquer un statut dont le blocage est
    // côté digest LOCAL - même classe de bug que le court-circuit fetchFailed:false &&
    // digest:null de juillet 2026 ci-dessous. Contrairement à 'local'/'registry_error', ce
    // n'est PAS un état permanent : ni cache_stale ni stale_retry_count ne doivent être
    // touchés ici (aucun appel à .set()), cette gouvernance reste à scanner.ts (prochain
    // scan complet) et routes/stacks.ts (dès que remote_config_digest apparaît en cache) -
    // les deux mécanismes doivent rester indépendants de ce court-circuit.
    it("resolution_status: 'local_digest_unavailable' déjà en cache → court-circuit immédiat, zéro appel réseau, zéro décrément de budget de retry, cache_stale/stale_retry_count jamais touchés (resolved:false)", async () => {
      mockDbChain.executeTakeFirst.mockResolvedValue({ resolution_status: 'local_digest_unavailable', stale_retry_count: 5 })

      const { getStacksForEnvironment } = await import('../../services/portainer')
      const { getRemoteDigest } = await import('../../services/registry')
      const mockGetStacks = getStacksForEnvironment as ReturnType<typeof vi.fn>
      const mockGetRemoteDigest = getRemoteDigest as ReturnType<typeof vi.fn>

      const { recheckEntry } = await import('../../services/staleRecheck')
      const outcome = await recheckEntry('library/postgres:17', 7)

      expect(outcome.resolved).toBe(false)
      expect(mockGetStacks).not.toHaveBeenCalled()
      expect(mockGetRemoteDigest).not.toHaveBeenCalled()
      // Ni updateTable().set(...), ni aucune écriture - contrairement à 'local'/
      // 'registry_error' au-dessus, qui remettent explicitement cache_stale/
      // stale_retry_count à 0.
      expect(mockDbChain.set).not.toHaveBeenCalled()
    })

    // Confirme que ce court-circuit ne fige pas non plus la ligne côté recheckStaleDigests()
    // : sans écriture sur cache_stale, la ligne reste sélectionnée par le WHERE cache_stale=1
    // à chaque cycle de 5 minutes (coût quasi nul : une seule lecture, aucun appel réseau),
    // jusqu'à ce que scanner.ts (scan complet) ou routes/stacks.ts (remote_config_digest
    // enfin en cache) la fasse évoluer indépendamment - pas ce cron.
    it("recheckStaleDigests() : une entrée cache_stale=1 avec resolution_status='local_digest_unavailable' est bien retenue par le WHERE cache_stale=1 mais ne déclenche aucun appel réseau via recheckEntry", async () => {
      mockDbChain.execute.mockResolvedValueOnce([
        { image_name: 'library/postgres:17', environment_id: 7, stale_retry_count: 5 },
      ])
      mockDbChain.executeTakeFirst.mockResolvedValue({ resolution_status: 'local_digest_unavailable', stale_retry_count: 5 })

      const { getRemoteDigest } = await import('../../services/registry')
      const mockGetRemoteDigest = getRemoteDigest as ReturnType<typeof vi.fn>

      const { recheckStaleDigests } = await import('../../services/staleRecheck')
      await recheckStaleDigests()

      expect(mockGetRemoteDigest).not.toHaveBeenCalled()
      expect(mockDbChain.set).not.toHaveBeenCalled()
    })

    it("non-régression : le cycle existant fetchFailed:false && digest:null (resolution_status: null) reste inchangé - resolved:true, reset, findCurrentService appelé normalement", async () => {
      mockDbChain.executeTakeFirst.mockResolvedValue({ resolution_status: null, stale_retry_count: 3 })
      const { getRemoteDigest } = await import('../../services/registry')
      ;(getRemoteDigest as ReturnType<typeof vi.fn>).mockReturnValue(
        Promise.resolve({ digest: null, checkedAt: new Date().toISOString(), fromCache: false, fetchFailed: false })
      )

      const { getStacksForEnvironment } = await import('../../services/portainer')
      const mockGetStacks = getStacksForEnvironment as ReturnType<typeof vi.fn>

      const { recheckEntry } = await import('../../services/staleRecheck')
      const outcome = await recheckEntry('ghcr.io/we-promise/sure:latest', 1)

      expect(outcome.resolved).toBe(true)
      expect(mockGetStacks).toHaveBeenCalled()
      expect(mockDbChain.set).toHaveBeenCalledWith(
        expect.objectContaining({ cache_stale: 0, stale_retry_count: 0 })
      )
    })
  })

  describe('triggerRecheck - garde de concurrence', () => {
    it('une seconde invocation concurrente pour la même clé retourne already-in-progress', async () => {
      const { getRemoteDigest } = await import('../../services/registry')
      let resolveDigest!: (v: { digest: string; checkedAt: string; fromCache: boolean; fetchFailed: boolean }) => void
      ;(getRemoteDigest as ReturnType<typeof vi.fn>).mockReturnValue(
        new Promise(resolve => { resolveDigest = resolve })
      )

      const { triggerRecheck } = await import('../../services/staleRecheck')

      const first = triggerRecheck('library/nginx:latest', 1)
      const second = await triggerRecheck('library/nginx:latest', 1)

      expect(second).toBe('already-in-progress')

      resolveDigest({ digest: 'sha256:x', checkedAt: new Date().toISOString(), fromCache: false, fetchFailed: false })
      expect(await first).toBe('started')
    })

    it('propage countsTowardBudget: false à recheckEntry (échec ne compte pas dans le budget)', async () => {
      mockDbChain.executeTakeFirst.mockResolvedValue({ stale_retry_count: 5 })
      const { getRemoteDigest } = await import('../../services/registry')
      ;(getRemoteDigest as ReturnType<typeof vi.fn>).mockReturnValue(
        Promise.resolve({ digest: null, checkedAt: new Date().toISOString(), fromCache: false, fetchFailed: true })
      )

      const { triggerRecheck } = await import('../../services/staleRecheck')
      await triggerRecheck('ghcr.io/we-promise/sure:latest', 1, { countsTowardBudget: false })

      expect(mockDbChain.set).not.toHaveBeenCalled()
    })

    it('une fois le recheck terminé, la clé est libérée et un nouvel appel peut démarrer', async () => {
      const { getRemoteDigest } = await import('../../services/registry')
      ;(getRemoteDigest as ReturnType<typeof vi.fn>).mockReturnValue(
        Promise.resolve({ digest: 'sha256:x', checkedAt: new Date().toISOString(), fromCache: false, fetchFailed: false })
      )

      const { triggerRecheck } = await import('../../services/staleRecheck')

      expect(await triggerRecheck('library/nginx:latest', 1)).toBe('started')
      expect(await triggerRecheck('library/nginx:latest', 1)).toBe('started')
    })
  })

  describe('recheckStaleDigests', () => {
    it('ne fait rien si aucune entrée cache_stale', async () => {
      mockDbChain.execute.mockResolvedValue([])

      const { recheckStaleDigests } = await import('../../services/staleRecheck')
      await recheckStaleDigests()

      const { db } = await import('../../db/client')
      expect(db.updateTable).not.toHaveBeenCalled()
    })

    it('traite une entrée stale existante (sous le seuil)', async () => {
      mockDbChain.execute.mockResolvedValue([
        { image_name: 'library/nginx:latest', environment_id: 1, stale_retry_count: 2 },
      ])
      mockDbChain.executeTakeFirst.mockResolvedValue({ stale_retry_count: 2 })

      const { getRemoteDigest } = await import('../../services/registry')
      ;(getRemoteDigest as ReturnType<typeof vi.fn>).mockReturnValue(
        Promise.resolve({ digest: 'sha256:resolved', checkedAt: new Date().toISOString(), fromCache: false, fetchFailed: false })
      )

      const { recheckStaleDigests } = await import('../../services/staleRecheck')
      await recheckStaleDigests()

      expect(mockDbChain.set).toHaveBeenCalledWith(
        expect.objectContaining({ remote_digest: 'sha256:resolved', cache_stale: 0 })
      )
    })

    it('ignore une entrée ayant déjà atteint la limite configurée (pas de nouvel appel registre)', async () => {
      mockGetPreference.mockResolvedValue('12')
      mockDbChain.execute.mockResolvedValue([
        { image_name: 'ghcr.io/we-promise/sure:latest', environment_id: 1, stale_retry_count: 12 },
      ])

      const { getRemoteDigest } = await import('../../services/registry')

      const { recheckStaleDigests } = await import('../../services/staleRecheck')
      await recheckStaleDigests()

      expect(getRemoteDigest).not.toHaveBeenCalled()
      expect(mockDbChain.set).not.toHaveBeenCalled()
    })

    it("bascule le statut exposé de 'en cours' vers 'abandonné' une fois la limite atteinte au fil des cycles", async () => {
      mockGetPreference.mockResolvedValue('3')
      const { getRemoteDigest } = await import('../../services/registry')
      ;(getRemoteDigest as ReturnType<typeof vi.fn>).mockReturnValue(
        Promise.resolve({ digest: null, checkedAt: new Date().toISOString(), fromCache: false, fetchFailed: true })
      )

      const { recheckStaleDigests, getStaleRetryMaxAttempts } = await import('../../services/staleRecheck')
      const maxAttempts = await getStaleRetryMaxAttempts()
      expect(maxAttempts).toBe(3)

      // Cycle 1: count 0 -> 1, still "in progress" (1 < 3)
      mockDbChain.execute.mockResolvedValue([
        { image_name: 'ghcr.io/we-promise/sure:latest', environment_id: 1, stale_retry_count: 0 },
      ])
      mockDbChain.executeTakeFirst.mockResolvedValue({ stale_retry_count: 0 })
      await recheckStaleDigests()
      expect(mockDbChain.set).toHaveBeenLastCalledWith({ stale_retry_count: 1 })
      let staleRetryExhausted = 1 >= maxAttempts
      expect(staleRetryExhausted).toBe(false)

      // Cycle 2: count 1 -> 2, still "in progress"
      mockDbChain.execute.mockResolvedValue([
        { image_name: 'ghcr.io/we-promise/sure:latest', environment_id: 1, stale_retry_count: 1 },
      ])
      mockDbChain.executeTakeFirst.mockResolvedValue({ stale_retry_count: 1 })
      await recheckStaleDigests()
      expect(mockDbChain.set).toHaveBeenLastCalledWith({ stale_retry_count: 2 })
      staleRetryExhausted = 2 >= maxAttempts
      expect(staleRetryExhausted).toBe(false)

      // Cycle 3: count 2 -> 3, now exhausted - this is what flips the exposed badge
      // from anchor-check to anchor-lost in GET /api/stacks (stale_retry_count >= maxAttempts).
      mockDbChain.execute.mockResolvedValue([
        { image_name: 'ghcr.io/we-promise/sure:latest', environment_id: 1, stale_retry_count: 2 },
      ])
      mockDbChain.executeTakeFirst.mockResolvedValue({ stale_retry_count: 2 })
      await recheckStaleDigests()
      expect(mockDbChain.set).toHaveBeenLastCalledWith({ stale_retry_count: 3 })
      staleRetryExhausted = 3 >= maxAttempts
      expect(staleRetryExhausted).toBe(true)

      const { logger } = await import('../../logger')
      expect(logger.warn).toHaveBeenCalledTimes(1)
    })
  })
})
