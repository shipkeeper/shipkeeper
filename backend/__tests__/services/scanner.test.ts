import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../../db/client', () => ({
  db: {
    selectFrom: vi.fn(),
    insertInto: vi.fn(),
    deleteFrom: vi.fn(),
    updateTable: vi.fn(),
  },
  getPreference: vi.fn(),
}))

vi.mock('../../config/env', () => ({
  env: { DEFAULT_LANGUAGE: 'fr' },
}))

vi.mock('../../services/llm/factory', () => ({
  generateChangelogSummary: vi.fn().mockResolvedValue(null),
}))

vi.mock('../../services/portainer', () => ({
  getEnvironments: vi.fn(),
  getEnvironment: vi.fn(),
  getStacksForEnvironment: vi.fn(),
  getEnvironmentPlatform: vi.fn().mockResolvedValue({ architecture: 'amd64', os: 'linux' }),
}))

vi.mock('../../services/registry', () => ({
  getRemoteDigest: vi.fn(),
  setResolutionStatus: vi.fn(),
  // D2/D4 consolidation: these two now live here too (migrated from routes/stacks.ts).
  setLocalDigestSourceConfig: vi.fn(),
  setLocalDigestUnavailable: vi.fn(),
}))

// Mocked as a black box at the resolveEffectiveImageRef boundary - scanner.ts only ever
// calls that one function, never resolveDanglingImage directly. resolveDanglingImage's
// own behavior (compose parsing, caching, dedup) is unit-tested in composeResolver.test.ts.
vi.mock('../../services/composeResolver', () => ({
  resolveEffectiveImageRef: vi.fn(),
}))

// Vue tableau de bord : testée pour elle-même via GET /api/stacks (routes/stacks.test.ts). Ici
// seul compte que le scanner reprenne SON décompte de stacks hissables pour la notification :
// countHoistable reste le vrai.
vi.mock('../../services/stackView', async importOriginal => ({
  ...await importOriginal<typeof import('../../services/stackView')>(),
  buildStacks: vi.fn(),
}))

vi.mock('../../services/ntfy', () => ({
  sendScanNotification: vi.fn(),
  sendScanFailedNotification: vi.fn(),
}))

import { db, getPreference } from '../../db/client'
import { getEnvironments, getEnvironment, getStacksForEnvironment, getEnvironmentPlatform } from '../../services/portainer'
import { getRemoteDigest, setResolutionStatus, setLocalDigestSourceConfig, setLocalDigestUnavailable } from '../../services/registry'
import { resolveEffectiveImageRef } from '../../services/composeResolver'
import { normalizeImageRef } from '../../services/imageVersion'
import { sendScanNotification, sendScanFailedNotification } from '../../services/ntfy'
import { buildStacks } from '../../services/stackView'
import { runScan, isScanRunning, purgeOldLogs } from '../../services/scanner'

const mockDb = db as unknown as {
  selectFrom: ReturnType<typeof vi.fn>
  insertInto: ReturnType<typeof vi.fn>
  deleteFrom: ReturnType<typeof vi.fn>
  updateTable: ReturnType<typeof vi.fn>
}
const mockGetPreference = getPreference as ReturnType<typeof vi.fn>
const mockGetEnvironments = getEnvironments as ReturnType<typeof vi.fn>
const mockGetEnvironment = getEnvironment as ReturnType<typeof vi.fn>
const mockGetStacks = getStacksForEnvironment as ReturnType<typeof vi.fn>
const mockGetEnvironmentPlatform = getEnvironmentPlatform as ReturnType<typeof vi.fn>
const mockGetRemoteDigest = getRemoteDigest as ReturnType<typeof vi.fn>
const mockSetResolutionStatus = setResolutionStatus as ReturnType<typeof vi.fn>
const mockSetLocalDigestSourceConfig = setLocalDigestSourceConfig as ReturnType<typeof vi.fn>
const mockSetLocalDigestUnavailable = setLocalDigestUnavailable as ReturnType<typeof vi.fn>
const mockResolveEffectiveImageRef = resolveEffectiveImageRef as ReturnType<typeof vi.fn>

// Default: no dangling-image resolution ever attempted - most tests in this file don't
// exercise that path, so falling through to the raw image/ref (like a managed stack with
// a normal tagged image) keeps them unaffected by the composeResolver mock.
function defaultResolveEffectiveImageRef(image: string) {
  return { image, ref: normalizeImageRef(image), resolutionAttempted: false, resolved: false }
}
const mockSendScanNotification = sendScanNotification as ReturnType<typeof vi.fn>
const mockBuildStacks = buildStacks as ReturnType<typeof vi.fn>

// Vue tableau de bord renvoyée par buildStacks : seuls hoistable (ici déduit du statut) et le
// hasUpdate des images importent au décompte. Une entrée = un statut (1 image à jour + 1 image à
// mettre à jour si update-available) ou [statut, nombre d'images à mettre à jour].
function dashboardView(...entries: (string | [string, number])[]) {
  return entries.map((entry, i) => {
    const [status, withUpdate] = typeof entry === 'string' ? [entry, entry === 'update-available' ? 1 : 0] : entry
    const images = [{ hasUpdate: false }, ...Array.from({ length: withUpdate }, () => ({ hasUpdate: true }))]
    return { id: i + 1, status, images, hoistable: status === 'update-available', hoistBlocker: null }
  })
}

function makeInsertChain() {
  const chain = { values: vi.fn(), onConflict: vi.fn(), execute: vi.fn().mockResolvedValue({}) }
  chain.values.mockReturnValue(chain)
  chain.onConflict.mockReturnValue(chain)
  return chain
}

function makeSelectChain(value: unknown) {
  const chain = { select: vi.fn(), where: vi.fn(), executeTakeFirst: vi.fn().mockResolvedValue(value) }
  chain.select.mockReturnValue(chain)
  chain.where.mockReturnValue(chain)
  return chain
}

function makeUpdateChain() {
  const chain = { set: vi.fn(), where: vi.fn(), execute: vi.fn().mockResolvedValue({}) }
  chain.set.mockReturnValue(chain)
  chain.where.mockReturnValue(chain)
  return chain
}

function makeDeleteChain(numDeleted = 0) {
  const chain = { where: vi.fn(), executeTakeFirst: vi.fn().mockResolvedValue({ numDeletedRows: numDeleted }) }
  chain.where.mockReturnValue(chain)
  return chain
}

const envOnline = { id: 1, name: 'production', status: 1, stackCount: 1, url: 'http://portainer' }
const envOffline = { id: 2, name: 'staging', status: 2, stackCount: 0, url: 'http://portainer' }

const stack = {
  name: 'myapp',
  environmentId: 1,
  portainerStackId: 10,
  isManaged: true,
  services: [{ containerName: 'myapp_web', image: 'nginx:latest', imageId: 'sha256:imageid1', digest: 'sha256:aaa', state: 'running' }],
}

beforeEach(() => {
  vi.clearAllMocks()
  mockDb.selectFrom.mockReturnValue(makeSelectChain({ value: '90' }))
  mockDb.insertInto.mockReturnValue(makeInsertChain())
  mockDb.deleteFrom.mockReturnValue(makeDeleteChain())
  mockDb.updateTable.mockReturnValue(makeUpdateChain())
  mockGetPreference.mockResolvedValue('"fr"')
  mockSendScanNotification.mockResolvedValue(undefined)
  mockGetEnvironmentPlatform.mockResolvedValue({ architecture: 'amd64', os: 'linux' })
  mockResolveEffectiveImageRef.mockImplementation((image: string) => Promise.resolve(defaultResolveEffectiveImageRef(image)))
  mockBuildStacks.mockResolvedValue(dashboardView('update-available'))
})

describe('runScan', () => {
  it('scans environments and returns summary', async () => {
    mockGetEnvironments.mockResolvedValue([envOnline])
    mockGetStacks.mockResolvedValue([stack])
    mockGetRemoteDigest.mockResolvedValue({ digest: 'sha256:bbb', checkedAt: new Date().toISOString(), fromCache: false })

    const result = await runScan('manual', 'alice')

    expect(result.scanned).toBe(1)
    expect(result.updatesFound).toBe(1)
    expect(result.errors).toBe(0)
    expect(mockSendScanNotification).toHaveBeenCalledTimes(1)
    expect(mockSendScanNotification).toHaveBeenCalledWith({
      stacksToHoist: 1,
      imagesToUpdate: 1,
      environments: [{ name: 'production', status: 'scanned', stacksToHoist: 1, imagesToUpdate: 1, errors: 0 }],
    })
  })

  it('résout la plateforme par environnement et la transmet à getRemoteDigest (arm64)', async () => {
    mockGetEnvironments.mockResolvedValue([envOnline])
    mockGetStacks.mockResolvedValue([stack])
    mockGetEnvironmentPlatform.mockResolvedValue({ architecture: 'arm64', os: 'linux' })
    mockGetRemoteDigest.mockResolvedValue({ digest: 'sha256:bbb', checkedAt: new Date().toISOString(), fromCache: false })

    await runScan('manual', 'alice')

    expect(mockGetEnvironmentPlatform).toHaveBeenCalledWith(envOnline.id)
    expect(mockGetRemoteDigest).toHaveBeenCalledWith({
      image: 'nginx:latest',
      environmentId: envOnline.id,
      imageId: 'sha256:imageid1',
      platform: { architecture: 'arm64', os: 'linux' },
      retryFailures: true,
    })
  })

  it('architecture non détectable (getEnvironmentPlatform → null) - pas de comparaison, pas de crash', async () => {
    mockGetEnvironments.mockResolvedValue([envOnline])
    mockGetStacks.mockResolvedValue([stack])
    mockGetEnvironmentPlatform.mockResolvedValue(null)

    const result = await runScan('manual', 'alice')

    expect(result.errors).toBe(0)
    expect(result.updatesFound).toBe(0)
    // Ne doit jamais interroger le registry contre une plateforme par défaut
    // supposée - risquerait un faux positif "Mise à jour" (cf. bug node-exporter)
    expect(mockGetRemoteDigest).not.toHaveBeenCalled()
  })

  it('sends the scan notification even when no updates are found (proof the scan ran)', async () => {
    mockGetEnvironments.mockResolvedValue([envOnline])
    mockGetStacks.mockResolvedValue([stack])
    mockGetRemoteDigest.mockResolvedValue({ digest: 'sha256:aaa', checkedAt: new Date().toISOString(), fromCache: true })
    mockBuildStacks.mockResolvedValue(dashboardView('up-to-date'))

    const result = await runScan('cron', 'Scheduler')

    expect(result.updatesFound).toBe(0)
    expect(mockSendScanNotification).toHaveBeenCalledWith({
      stacksToHoist: 0,
      imagesToUpdate: 0,
      environments: [{ name: 'production', status: 'scanned', stacksToHoist: 0, imagesToUpdate: 0, errors: 0 }],
    })
  })

  it('sends ONE aggregated notification for a multi-environment scan, offline and unreachable environments included', async () => {
    const envUnreachable = { id: 3, name: 'dev', status: 1, stackCount: 1, url: 'http://portainer' }
    mockGetEnvironments.mockResolvedValue([envOnline, envOffline, envUnreachable])
    mockGetStacks.mockImplementation((id: number) =>
      id === envUnreachable.id ? Promise.reject(new Error('Portainer 500')) : Promise.resolve([stack])
    )
    mockGetRemoteDigest.mockResolvedValue({ digest: 'sha256:newer', checkedAt: new Date().toISOString(), fromCache: false })

    await runScan('cron', 'Scheduler')

    expect(mockSendScanNotification).toHaveBeenCalledTimes(1)
    expect(mockSendScanNotification).toHaveBeenCalledWith({
      stacksToHoist: 1,
      imagesToUpdate: 1,
      environments: [
        { name: 'production', status: 'scanned', stacksToHoist: 1, imagesToUpdate: 1, errors: 0 },
        { name: 'staging', status: 'offline', stacksToHoist: 0, imagesToUpdate: 0, errors: 0 },
        { name: 'dev', status: 'unreachable', stacksToHoist: 0, imagesToUpdate: 0, errors: 0 },
      ],
    })
  })

  it.each(['fr', 'en'] as const)('LLM summary is requested in DEFAULT_LANGUAGE (%s), never from the ui.language preference', async lang => {
    const { env } = await import('../../config/env')
    const mutableEnv = env as { DEFAULT_LANGUAGE: 'fr' | 'en' }
    const previous = mutableEnv.DEFAULT_LANGUAGE
    mutableEnv.DEFAULT_LANGUAGE = lang
    try {
      const { generateChangelogSummary } = await import('../../services/llm/factory')
      mockGetEnvironments.mockResolvedValue([envOnline])
      mockGetStacks.mockResolvedValue([stack])
      mockGetRemoteDigest.mockResolvedValue({ digest: 'sha256:newer', checkedAt: new Date().toISOString(), fromCache: false })

      await runScan('manual', 'alice')

      expect(generateChangelogSummary).toHaveBeenCalledWith('nginx:latest', null, null, lang)
      expect(mockGetPreference).not.toHaveBeenCalledWith('ui.language')
    } finally {
      mutableEnv.DEFAULT_LANGUAGE = previous
    }
  })

  it('notification : une stack Git ou exclue avec mise à jour ne compte ni en stacks ni en images', async () => {
    mockGetEnvironments.mockResolvedValue([envOnline])
    mockGetStacks.mockResolvedValue([stack])
    mockGetRemoteDigest.mockResolvedValue({ digest: 'sha256:bbb', checkedAt: new Date().toISOString(), fromCache: false })
    const [normal, git, excluded] = dashboardView(['update-available', 1], ['update-available', 2], ['update-available', 3])
    mockBuildStacks.mockResolvedValue([normal, { ...git, gitManaged: true, hoistable: false, hoistBlocker: 'git-managed' }, { ...excluded, isExcluded: true, hoistable: false, hoistBlocker: 'excluded' }])

    await runScan('manual', 'alice')

    expect(mockSendScanNotification).toHaveBeenCalledWith({
      stacksToHoist: 1,
      imagesToUpdate: 1,
      environments: [{ name: 'production', status: 'scanned', stacksToHoist: 1, imagesToUpdate: 1, errors: 0 }],
    })
  })

  it('stacks à hisser et leurs images = vue tableau de bord, pas le nombre de services', async () => {
    const twoServiceStack = {
      ...stack,
      services: [
        { containerName: 'myapp_web', image: 'nginx:latest', imageId: 'sha256:imageid1', digest: 'sha256:aaa', state: 'running' },
        { containerName: 'myapp_worker', image: 'redis:7', imageId: 'sha256:imageid2', digest: 'sha256:bbb', state: 'running' },
      ],
    }
    const unmanagedStack = { ...stack, name: 'other', portainerStackId: 11, isManaged: false }
    const erroredStack = { ...stack, name: 'third', portainerStackId: 12 }
    mockGetEnvironments.mockResolvedValue([envOnline])
    mockGetStacks.mockResolvedValue([twoServiceStack, unmanagedStack, erroredStack])
    mockGetRemoteDigest.mockResolvedValue({ digest: 'sha256:newer', checkedAt: new Date().toISOString(), fromCache: false })
    // Ce que le tableau de bord affiche : 1 « Mise à jour », 1 non surveillée (non gérée par
    // ShipKeeper), 1 en erreur (statut prioritaire sur update-available).
    mockBuildStacks.mockResolvedValue(dashboardView(['update-available', 2], ['untracked', 0], ['error', 1]))

    const result = await runScan('manual', 'alice')

    // Le sondage, lui, a bien trouvé 3 services à mettre à jour (historique, ScanResult) - la stack
    // hors Portainer n'est pas interrogée…
    expect(result.updatesFound).toBe(3)
    // …mais la notification reprend le compteur du tableau de bord, calculé sur les mêmes
    // stacks et la même plateforme que le sondage.
    expect(mockBuildStacks).toHaveBeenCalledWith(envOnline.id, [twoServiceStack, unmanagedStack, erroredStack], { architecture: 'amd64', os: 'linux' })
    // Images : seules celles des stacks update-available (2), pas celle de la stack en erreur.
    expect(mockSendScanNotification).toHaveBeenCalledWith({
      stacksToHoist: 1,
      imagesToUpdate: 2,
      environments: [{ name: 'production', status: 'scanned', stacksToHoist: 1, imagesToUpdate: 2, errors: 0 }],
    })
  })

  it('totaux multi-environnements = somme des compteurs tableau de bord de chaque environnement', async () => {
    const envOther = { id: 4, name: 'edge', status: 1, stackCount: 1, url: 'http://portainer' }
    mockGetEnvironments.mockResolvedValue([envOnline, envOther])
    mockGetStacks.mockResolvedValue([stack])
    mockGetRemoteDigest.mockResolvedValue({ digest: 'sha256:newer', checkedAt: new Date().toISOString(), fromCache: false })
    mockBuildStacks.mockImplementation((id: number) =>
      Promise.resolve(id === envOnline.id ? dashboardView(['update-available', 1], ['update-available', 3]) : dashboardView('update-available', 'up-to-date'))
    )

    await runScan('cron', 'Scheduler')

    expect(mockSendScanNotification).toHaveBeenCalledWith({
      stacksToHoist: 3,
      imagesToUpdate: 5,
      environments: [
        { name: 'production', status: 'scanned', stacksToHoist: 2, imagesToUpdate: 4, errors: 0 },
        { name: 'edge', status: 'scanned', stacksToHoist: 1, imagesToUpdate: 1, errors: 0 },
      ],
    })
  })

  it('échec du calcul de la vue tableau de bord → 0 stack annoncée et 1 erreur, le sondage aboutit', async () => {
    mockGetEnvironments.mockResolvedValue([envOnline])
    mockGetStacks.mockResolvedValue([stack])
    mockGetRemoteDigest.mockResolvedValue({ digest: 'sha256:newer', checkedAt: new Date().toISOString(), fromCache: false })
    mockBuildStacks.mockRejectedValue(new Error('cache read failed'))

    const result = await runScan('manual', 'alice')

    expect(result.errors).toBe(1)
    expect(mockSendScanNotification).toHaveBeenCalledWith({
      stacksToHoist: 0,
      imagesToUpdate: 0,
      environments: [{ name: 'production', status: 'scanned', stacksToHoist: 0, imagesToUpdate: 0, errors: 1 }],
    })
  })

  it('stacks inaccessibles → vue tableau de bord non calculée', async () => {
    mockGetEnvironments.mockResolvedValue([envOnline])
    mockGetStacks.mockRejectedValue(new Error('Portainer 500'))

    await runScan('manual', 'alice')

    expect(mockBuildStacks).not.toHaveBeenCalled()
  })

  it('scoped scan (single environment) → the notification lists that environment', async () => {
    mockGetEnvironment.mockResolvedValue(envOnline)
    mockGetStacks.mockResolvedValue([stack])
    mockGetRemoteDigest.mockResolvedValue({ digest: 'sha256:newer', checkedAt: new Date().toISOString(), fromCache: false })

    await runScan('manual', 'alice', envOnline.id)

    expect(mockGetEnvironments).not.toHaveBeenCalled()
    expect(mockSendScanNotification).toHaveBeenCalledTimes(1)
    expect(mockSendScanNotification).toHaveBeenCalledWith({
      stacksToHoist: 1,
      imagesToUpdate: 1,
      environments: [{ name: 'production', status: 'scanned', stacksToHoist: 1, imagesToUpdate: 1, errors: 0 }],
    })
  })

  it('scoped scan on an environment Portainer cannot return → listed as not scouted, never silently dropped', async () => {
    mockGetEnvironment.mockResolvedValue(null)

    await runScan('manual', 'alice', 42)

    expect(mockSendScanNotification).toHaveBeenCalledWith({
      stacksToHoist: 0,
      imagesToUpdate: 0,
      environments: [{ name: '#42', status: 'unreachable', stacksToHoist: 0, imagesToUpdate: 0, errors: 0 }],
    })
  })

  it('image ghcr/gcr/quay avec digest distant différent → hasUpdate détecté comme pour Docker Hub', async () => {
    const ghcrStack = {
      ...stack,
      services: [{ containerName: 'myapp_web', image: 'ghcr.io/myorg/myapp:latest', imageId: 'sha256:imageid1', digest: 'sha256:aaa', state: 'running' }],
    }
    mockGetEnvironments.mockResolvedValue([envOnline])
    mockGetStacks.mockResolvedValue([ghcrStack])
    mockGetRemoteDigest.mockResolvedValue({ digest: 'sha256:newghcr', checkedAt: new Date().toISOString(), fromCache: false, fetchFailed: false })

    const result = await runScan('manual', 'alice')

    expect(result.updatesFound).toBe(1)
    expect(result.errors).toBe(0)
  })

  it('image ghcr/gcr/quay avec fetchFailed:true (registry_error/network-error) → scan continue sans crash, pas de faux hasUpdate', async () => {
    const ghcrStack = {
      ...stack,
      services: [{ containerName: 'myapp_web', image: 'ghcr.io/myorg/myapp:latest', imageId: 'sha256:imageid1', digest: 'sha256:aaa', state: 'running' }],
    }
    mockGetEnvironments.mockResolvedValue([envOnline])
    mockGetStacks.mockResolvedValue([ghcrStack])
    mockGetRemoteDigest.mockResolvedValue({ digest: null, checkedAt: new Date().toISOString(), fromCache: false, fetchFailed: true })

    const result = await runScan('manual', 'alice')

    // scanner.ts ne consulte pas fetchFailed à ce site (comportement préexistant,
    // inchangé par ce chantier) - digest:null suffit à empêcher hasUpdate, pas d'erreur levée
    expect(result.updatesFound).toBe(0)
    expect(result.errors).toBe(0)
  })

  it('handles offline environment gracefully', async () => {
    mockGetEnvironments.mockResolvedValue([envOffline])
    mockGetStacks.mockResolvedValue([])

    const result = await runScan('cron', 'Scheduler')

    expect(result.scanned).toBe(0)
    expect(mockGetStacks).not.toHaveBeenCalled()
    expect(mockSendScanNotification).toHaveBeenCalledWith({
      stacksToHoist: 0,
      imagesToUpdate: 0,
      environments: [{ name: 'staging', status: 'offline', stacksToHoist: 0, imagesToUpdate: 0, errors: 0 }],
    })
  })

  it("persiste l'actor transmis dans scan_history", async () => {
    mockGetEnvironments.mockResolvedValue([envOnline])
    mockGetStacks.mockResolvedValue([stack])
    mockGetRemoteDigest.mockResolvedValue({ digest: 'sha256:aaa', checkedAt: new Date().toISOString(), fromCache: true })

    await runScan('manual', 'alice')

    const chain = mockDb.insertInto.mock.results[0]?.value as { values: ReturnType<typeof vi.fn> }
    const scanHistoryCall = chain.values.mock.calls.find(
      call => 'triggered_by' in (call[0] as Record<string, unknown>)
    )
    expect(scanHistoryCall?.[0]).toMatchObject({ triggered_by: 'manual', actor: 'alice' })
  })

  // V1.9 : trois sondages à errors: 0 alors que shipkeeper et n8n s'affichaient « Erreur ». Les
  // erreurs du sondage sont les images affichées « Erreur » sur la vue (imageStatus), pas seulement
  // les vérifications interrompues.
  it('errors = images affichées « Erreur » sur la vue, dans scan_history et la notification', async () => {
    mockGetEnvironments.mockResolvedValue([envOnline])
    mockGetStacks.mockResolvedValue([stack])
    mockGetRemoteDigest.mockResolvedValue({ digest: 'sha256:aaa', checkedAt: new Date().toISOString(), fromCache: true, fetchFailed: false })
    mockBuildStacks.mockResolvedValue([
      { id: 1, status: 'error', hoistable: false, hoistBlocker: null, images: [{ hasError: true, hasUpdate: false }, { hasError: false, hasUpdate: false }] },
      // Erreur passe devant tout : une image en erreur ET stale compte une fois.
      { id: 2, status: 'error', hoistable: false, hoistBlocker: null, images: [{ hasError: true, cacheStale: true, hasUpdate: false }] },
      // Panne passagère avec une donnée valide : affichée « Mise à jour », pas comptée.
      { id: 3, status: 'update-available', hoistable: true, hoistBlocker: null, images: [{ hasError: false, fetchError: 'failed', hasUpdate: true }] },
    ])

    const result = await runScan('manual', 'alice')

    expect(result.errors).toBe(2)
    const chain = mockDb.insertInto.mock.results[0]?.value as { values: ReturnType<typeof vi.fn> }
    const scanHistoryCall = chain.values.mock.calls.find(call => 'triggered_by' in (call[0] as Record<string, unknown>))
    expect(scanHistoryCall?.[0]).toMatchObject({ errors: 2 })
    expect(mockSendScanNotification).toHaveBeenCalledWith({
      stacksToHoist: 1,
      imagesToUpdate: 1,
      environments: [{ name: 'production', status: 'scanned', stacksToHoist: 1, imagesToUpdate: 1, errors: 2 }],
    })
  })

  it('images en « Erreur » seulement : la purge des lignes orphelines a bien lieu (garde sur les vérifications interrompues)', async () => {
    mockGetEnvironments.mockResolvedValue([envOnline])
    mockGetStacks.mockResolvedValue([stack])
    mockGetRemoteDigest.mockResolvedValue({ digest: 'sha256:aaa', checkedAt: new Date().toISOString(), fromCache: true, fetchFailed: false })
    mockBuildStacks.mockResolvedValue([{ id: 1, status: 'error', hoistable: false, hoistBlocker: null, images: [{ hasError: true, hasUpdate: false }] }])

    await runScan('manual', 'alice')

    expect(mockDb.deleteFrom).toHaveBeenCalledWith('image_digest_cache')
  })

  it('counts errors per failing image without stopping scan', async () => {
    mockGetEnvironments.mockResolvedValue([envOnline])
    mockGetStacks.mockResolvedValue([stack])
    mockGetRemoteDigest.mockRejectedValue(new Error('network error'))

    const result = await runScan('manual', 'alice')

    expect(result.errors).toBe(1)
    expect(result.scanned).toBe(1)
  })

  it('throws SCAN_IN_PROGRESS if already running', async () => {
    mockGetEnvironments.mockImplementation(
      () => new Promise(resolve => setTimeout(() => resolve([]), 100))
    )

    const firstScan = runScan('manual', 'alice')
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(isScanRunning()).toBe(true)

    await expect(runScan('manual', 'alice')).rejects.toThrow('SCAN_IN_PROGRESS')
    await firstScan
  })

  it('resets scanRunning to false even on error', async () => {
    mockGetEnvironments.mockRejectedValue(new Error('Portainer down'))

    await expect(runScan('cron', 'Scheduler')).rejects.toThrow()
    expect(isScanRunning()).toBe(false)
  })

  it('environmentId fourni - ne scanne que cet environnement, sans lister tous les endpoints', async () => {
    mockGetEnvironment.mockResolvedValue(envOnline)
    mockGetStacks.mockResolvedValue([stack])
    mockGetRemoteDigest.mockResolvedValue({ digest: 'sha256:bbb', checkedAt: new Date().toISOString(), fromCache: false })

    const result = await runScan('manual', 'alice', envOnline.id)

    expect(mockGetEnvironment).toHaveBeenCalledWith(envOnline.id)
    expect(mockGetEnvironments).not.toHaveBeenCalled()
    expect(mockGetStacks).toHaveBeenCalledTimes(1)
    expect(mockGetStacks).toHaveBeenCalledWith(envOnline.id)
    expect(result.scanned).toBe(1)
  })

  it('environmentId absent - comportement inchangé (scan complet via getEnvironments)', async () => {
    mockGetEnvironments.mockResolvedValue([envOnline])
    mockGetStacks.mockResolvedValue([stack])
    mockGetRemoteDigest.mockResolvedValue({ digest: 'sha256:aaa', checkedAt: new Date().toISOString(), fromCache: true })

    const result = await runScan('cron', 'Scheduler')

    expect(mockGetEnvironments).toHaveBeenCalledTimes(1)
    expect(mockGetEnvironment).not.toHaveBeenCalled()
    expect(result.scanned).toBe(1)
  })

  it('environmentId fourni mais introuvable - scan vide, pas de crash', async () => {
    mockGetEnvironment.mockResolvedValue(null)

    const result = await runScan('manual', 'alice', 999)

    expect(result.scanned).toBe(0)
    expect(mockGetStacks).not.toHaveBeenCalled()
  })

  describe('résolution des images dangling (digest brut)', () => {
    const danglingStack = {
      name: 'myapp',
      environmentId: 1,
      portainerStackId: 10,
      isManaged: true,
      services: [{
        containerName: 'myapp_plex_1',
        image: 'sha256:' + 'a'.repeat(64),
        imageId: 'sha256:imageid1',
        digest: 'sha256:' + 'a'.repeat(64),
        state: 'running',
        composeService: 'plex',
      }],
    }

    it('digest brut + service trouvé dans le compose → résolution correcte, clé de cache = image résolue', async () => {
      mockGetEnvironments.mockResolvedValue([envOnline])
      mockGetStacks.mockResolvedValue([danglingStack])
      mockResolveEffectiveImageRef.mockResolvedValue({
        image: 'plexinc/pms-docker:latest',
        ref: normalizeImageRef('plexinc/pms-docker:latest'),
        resolutionAttempted: true,
        resolved: true,
      })
      mockGetRemoteDigest.mockResolvedValue({ digest: 'sha256:bbb', checkedAt: new Date().toISOString(), fromCache: false })

      await runScan('manual', 'alice')

      expect(mockResolveEffectiveImageRef).toHaveBeenCalledWith(danglingStack.services[0].image, 10, 'plex', danglingStack.services[0].containerId)
      expect(mockGetRemoteDigest).toHaveBeenCalledWith(
        expect.objectContaining({ image: 'plexinc/pms-docker:latest' })
      )
      const insertChain = mockDb.insertInto.mock.results[0]?.value as { values: ReturnType<typeof vi.fn> }
      expect(insertChain.values).toHaveBeenCalledWith(
        expect.objectContaining({ image_name: 'plexinc/pms-docker:latest' })
      )
      expect(mockSetResolutionStatus).not.toHaveBeenCalled()
    })

    it('digest brut + composeService absent sur le service → fallback unresolved, pas d\'appel de résolution', async () => {
      const stackNoComposeService = {
        ...danglingStack,
        services: [{ ...danglingStack.services[0], composeService: undefined }],
      }
      mockGetEnvironments.mockResolvedValue([envOnline])
      mockGetStacks.mockResolvedValue([stackNoComposeService])

      const result = await runScan('manual', 'alice')

      expect(mockResolveEffectiveImageRef).toHaveBeenCalledWith(danglingStack.services[0].image, 10, undefined, danglingStack.services[0].containerId)
      expect(mockSetResolutionStatus).not.toHaveBeenCalled()
      expect(result.errors).toBe(0)
    })

    it('digest brut + service non trouvé dans le YAML parsé → fallback unresolved, resolution_status écrit', async () => {
      const rawRef = normalizeImageRef(danglingStack.services[0].image)
      mockGetEnvironments.mockResolvedValue([envOnline])
      mockGetStacks.mockResolvedValue([danglingStack])
      mockResolveEffectiveImageRef.mockResolvedValue({
        image: danglingStack.services[0].image,
        ref: rawRef,
        resolutionAttempted: true,
        resolved: false,
      })

      const result = await runScan('manual', 'alice')

      expect(mockSetResolutionStatus).toHaveBeenCalledWith(
        `${rawRef.repository}:${rawRef.tag}`,
        envOnline.id,
        'unresolved',
        'local'
      )
      expect(result.errors).toBe(0)
    })

    it('digest brut + parsing YAML qui échoue → fallback unresolved, pas de crash du scan', async () => {
      const rawRef = normalizeImageRef(danglingStack.services[0].image)
      mockGetEnvironments.mockResolvedValue([envOnline])
      mockGetStacks.mockResolvedValue([danglingStack])
      mockResolveEffectiveImageRef.mockResolvedValue({
        image: danglingStack.services[0].image,
        ref: rawRef,
        resolutionAttempted: true,
        resolved: false,
      })

      const result = await runScan('manual', 'alice')

      expect(result.errors).toBe(0)
      expect(result.scanned).toBe(1)
    })

    it('stack multi-services (arr-stack) - chaque container résolu indépendamment vers son bon service', async () => {
      const arrStack = {
        name: 'arr',
        environmentId: 1,
        portainerStackId: 20,
        isManaged: true,
        services: [
          {
            containerName: 'sonarr', image: 'sha256:' + 'b'.repeat(64), imageId: 'id-sonarr',
            digest: 'sha256:' + 'b'.repeat(64), state: 'running', composeService: 'sonarr',
          },
          {
            containerName: 'radarr', image: 'sha256:' + 'c'.repeat(64), imageId: 'id-radarr',
            digest: 'sha256:' + 'c'.repeat(64), state: 'running', composeService: 'radarr',
          },
        ],
      }
      mockGetEnvironments.mockResolvedValue([envOnline])
      mockGetStacks.mockResolvedValue([arrStack])
      mockResolveEffectiveImageRef.mockImplementation((_image: string, _stackId: number, service: string) => {
        const resolved = `lscr.io/linuxserver/${service}:latest`
        return Promise.resolve({ image: resolved, ref: normalizeImageRef(resolved), resolutionAttempted: true, resolved: true })
      })
      mockGetRemoteDigest.mockResolvedValue({ digest: 'sha256:bbb', checkedAt: new Date().toISOString(), fromCache: false })

      await runScan('manual', 'alice')

      expect(mockResolveEffectiveImageRef).toHaveBeenCalledWith(arrStack.services[0].image, 20, 'sonarr', arrStack.services[0].containerId)
      expect(mockResolveEffectiveImageRef).toHaveBeenCalledWith(arrStack.services[1].image, 20, 'radarr', arrStack.services[1].containerId)
      expect(mockGetRemoteDigest).toHaveBeenCalledWith(
        expect.objectContaining({ image: 'lscr.io/linuxserver/sonarr:latest' })
      )
      expect(mockGetRemoteDigest).toHaveBeenCalledWith(
        expect.objectContaining({ image: 'lscr.io/linuxserver/radarr:latest' })
      )
    })

    it('stack non managée (portainerStackId null) → pas de tentative de résolution', async () => {
      const unmanagedDanglingStack = { ...danglingStack, portainerStackId: null, isManaged: false }
      mockGetEnvironments.mockResolvedValue([envOnline])
      mockGetStacks.mockResolvedValue([unmanagedDanglingStack])

      await runScan('manual', 'alice')

      expect(mockSetResolutionStatus).not.toHaveBeenCalled()
    })

    it('stack hors Portainer → aucun appel registre (résultat jamais affiché)', async () => {
      const unmanagedStack = {
        name: 'demo-site',
        environmentId: 1,
        portainerStackId: null,
        isManaged: false,
        services: [{ containerName: 'portal', image: 'demo-site-portal', imageId: 'sha256:portal-id', digest: 'sha256:portal', state: 'running' }],
      }
      mockGetEnvironments.mockResolvedValue([envOnline])
      mockGetStacks.mockResolvedValue([unmanagedStack])

      await runScan('manual', 'alice')

      expect(mockGetRemoteDigest).not.toHaveBeenCalled()
      expect(mockResolveEffectiveImageRef).not.toHaveBeenCalled()
    })
  })

  // D2/D4 (consolidation depuis routes/stacks.ts - voir les notes internes,
  // session sur la clôture du "deux scans pour résoudre local_digest_unavailable").
  // ImageManifestDescriptor absent (service.digest === null) mais origine résolvable :
  // comparaison ImageID local vs remote_config_digest résolu DANS LA MÊME PASSE, plus
  // d'écriture depuis routes/stacks.ts (chemin de lecture pure désormais).
  describe('D2/D4 - repli config.digest (consolidé depuis routes/stacks.ts)', () => {
    const d4Stack = {
      name: 'myapp',
      environmentId: 1,
      portainerStackId: 10,
      isManaged: true,
      services: [{
        containerName: 'readur-postgres',
        image: 'postgres:17',
        imageId: 'sha256:2d6ecff94c7417f93799039c2884c5d86515ec6e8289b1141ce6773de40f538d',
        digest: null,
        state: 'running',
      }],
    }

    it('ImageID local == remote.configDigest (même passe) → local_digest_source persisté "config", hasUpdate false, updatesFound à 0', async () => {
      mockGetEnvironments.mockResolvedValue([envOnline])
      mockGetStacks.mockResolvedValue([d4Stack])
      mockDb.selectFrom.mockReturnValue(makeSelectChain({ resolution_status: null, local_digest_source: null }))
      mockGetRemoteDigest.mockResolvedValue({
        digest: null,
        configDigest: d4Stack.services[0].imageId,
        checkedAt: new Date().toISOString(),
        fromCache: false,
        fetchFailed: false,
      })

      const result = await runScan('manual', 'alice')

      expect(mockSetLocalDigestSourceConfig).toHaveBeenCalledWith('library/postgres:17', envOnline.id, false)
      expect(mockSetLocalDigestUnavailable).not.toHaveBeenCalled()
      expect(result.updatesFound).toBe(0)
      // La comparaison D4 alimente le MÊME hasUpdate que la logique existante (updatesFound,
      // notification, résumé LLM) - pas un mécanisme parallèle.
      const insertChain = mockDb.insertInto.mock.results[0]?.value as { values: ReturnType<typeof vi.fn> }
      expect(insertChain.values).toHaveBeenCalledWith(
        expect.objectContaining({ local_digest: d4Stack.services[0].imageId, local_digest_source: 'config' })
      )
    })

    it('ImageID local != remote.configDigest (même passe) → hasUpdate true, updatesFound incrémenté', async () => {
      mockGetEnvironments.mockResolvedValue([envOnline])
      mockGetStacks.mockResolvedValue([d4Stack])
      mockDb.selectFrom.mockReturnValue(makeSelectChain({ resolution_status: null, local_digest_source: null }))
      mockGetRemoteDigest.mockResolvedValue({
        digest: null,
        configDigest: 'sha256:' + 'f'.repeat(64),
        checkedAt: new Date().toISOString(),
        fromCache: false,
        fetchFailed: false,
      })

      const result = await runScan('manual', 'alice')

      expect(result.updatesFound).toBe(1)
      expect(mockSetLocalDigestSourceConfig).toHaveBeenCalledWith('library/postgres:17', envOnline.id, false)
    })

    it('clearsStaleGuard : resolution_status="local_digest_unavailable" périmé (passe précédente) → effacé dès que le repli config.digest réussit dans CETTE passe', async () => {
      mockGetEnvironments.mockResolvedValue([envOnline])
      mockGetStacks.mockResolvedValue([d4Stack])
      mockDb.selectFrom.mockReturnValue(makeSelectChain({ resolution_status: 'local_digest_unavailable', local_digest_source: null }))
      mockGetRemoteDigest.mockResolvedValue({
        digest: null,
        configDigest: d4Stack.services[0].imageId,
        checkedAt: new Date().toISOString(),
        fromCache: false,
        fetchFailed: false,
      })

      await runScan('manual', 'alice')

      expect(mockSetLocalDigestSourceConfig).toHaveBeenCalledWith('library/postgres:17', envOnline.id, true)
    })

    it('garde anti-écrasement : resolution_status="unresolved" préexistant (posé par le repli dangling, raison sans rapport) → jamais effacé par le repli config.digest, même quand il réussit', async () => {
      mockGetEnvironments.mockResolvedValue([envOnline])
      mockGetStacks.mockResolvedValue([d4Stack])
      mockDb.selectFrom.mockReturnValue(makeSelectChain({ resolution_status: 'unresolved', local_digest_source: null }))
      mockGetRemoteDigest.mockResolvedValue({
        digest: null,
        configDigest: d4Stack.services[0].imageId,
        checkedAt: new Date().toISOString(),
        fromCache: false,
        fetchFailed: false,
      })

      await runScan('manual', 'alice')

      // clearsStaleGuard doit être false : seul 'local_digest_unavailable' est jamais
      // effacé par ce chemin, jamais un 'unresolved'/'local'/'registry_error' étranger.
      expect(mockSetLocalDigestSourceConfig).toHaveBeenCalledWith('library/postgres:17', envOnline.id, false)
    })

    // PRIORITÉ ABSOLUE DE VÉRIFICATION (demandée explicitement) : le discriminant
    // fetchFailed doit être testé littéralement à scanner.ts:161 dans le code migré.
    it('fetchFailed:false && digest:null ("no attempt made") → SEUL cas légitime pour local_digest_unavailable', async () => {
      mockGetEnvironments.mockResolvedValue([envOnline])
      mockGetStacks.mockResolvedValue([d4Stack])
      mockDb.selectFrom.mockReturnValue(makeSelectChain({ resolution_status: null, local_digest_source: null }))
      mockGetRemoteDigest.mockResolvedValue({
        digest: null,
        configDigest: null,
        checkedAt: new Date().toISOString(),
        fromCache: false,
        fetchFailed: false,
      })

      await runScan('manual', 'alice')

      expect(mockSetLocalDigestUnavailable).toHaveBeenCalledWith('library/postgres:17', envOnline.id)
      expect(mockSetLocalDigestSourceConfig).not.toHaveBeenCalled()
    })

    it.each(['network-error', 'rate-limit', 'auth-failed'] as const)(
      'fetchFailed:true (%s, échec registre réel) → local_digest_unavailable JAMAIS écrit - ne doit jamais masquer une vraie erreur registre',
      async () => {
        mockGetEnvironments.mockResolvedValue([envOnline])
        mockGetStacks.mockResolvedValue([d4Stack])
        mockDb.selectFrom.mockReturnValue(makeSelectChain({ resolution_status: null, local_digest_source: null }))
        mockGetRemoteDigest.mockResolvedValue({
          digest: null,
          configDigest: null,
          checkedAt: new Date().toISOString(),
          fromCache: false,
          fetchFailed: true,
        })

        await runScan('manual', 'alice')

        expect(mockSetLocalDigestUnavailable).not.toHaveBeenCalled()
        expect(mockSetLocalDigestSourceConfig).not.toHaveBeenCalled()
      }
    )

    it('déjà marqué local_digest_unavailable, toujours pas de configDigest cette passe → pas de ré-écriture (garde anti-écriture redondante)', async () => {
      mockGetEnvironments.mockResolvedValue([envOnline])
      mockGetStacks.mockResolvedValue([d4Stack])
      mockDb.selectFrom.mockReturnValue(makeSelectChain({ resolution_status: 'local_digest_unavailable', local_digest_source: null }))
      mockGetRemoteDigest.mockResolvedValue({
        digest: null,
        configDigest: null,
        checkedAt: new Date().toISOString(),
        fromCache: false,
        fetchFailed: false,
      })

      await runScan('manual', 'alice')

      expect(mockSetLocalDigestUnavailable).not.toHaveBeenCalled()
    })

    it('déjà local_digest_source="config" et resolution_status déjà null → pas de ré-écriture (garde anti-écriture redondante)', async () => {
      mockGetEnvironments.mockResolvedValue([envOnline])
      mockGetStacks.mockResolvedValue([d4Stack])
      mockDb.selectFrom.mockReturnValue(makeSelectChain({ resolution_status: null, local_digest_source: 'config' }))
      mockGetRemoteDigest.mockResolvedValue({
        digest: null,
        configDigest: d4Stack.services[0].imageId,
        checkedAt: new Date().toISOString(),
        fromCache: false,
        fetchFailed: false,
      })

      await runScan('manual', 'alice')

      expect(mockSetLocalDigestSourceConfig).not.toHaveBeenCalled()
    })

    it('platform indéterminé (getEnvironmentPlatform → null) → le bloc D2/D4 entier ne s\'exécute pas, aucune écriture', async () => {
      mockGetEnvironments.mockResolvedValue([envOnline])
      mockGetStacks.mockResolvedValue([d4Stack])
      mockGetEnvironmentPlatform.mockResolvedValue(null)

      await runScan('manual', 'alice')

      expect(mockSetLocalDigestSourceConfig).not.toHaveBeenCalled()
      expect(mockSetLocalDigestUnavailable).not.toHaveBeenCalled()
      expect(mockDb.selectFrom).not.toHaveBeenCalled()
    })

    it('chemin principal (ImageManifestDescriptor présent, service.digest non-null) → bloc D2/D4 jamais atteint, zéro régression', async () => {
      mockGetEnvironments.mockResolvedValue([envOnline])
      mockGetStacks.mockResolvedValue([stack])
      mockGetRemoteDigest.mockResolvedValue({
        digest: 'sha256:bbb',
        configDigest: 'sha256:bbb',
        checkedAt: new Date().toISOString(),
        fromCache: false,
        fetchFailed: false,
      })

      await runScan('manual', 'alice')

      expect(mockSetLocalDigestSourceConfig).not.toHaveBeenCalled()
      expect(mockSetLocalDigestUnavailable).not.toHaveBeenCalled()
      expect(mockDb.selectFrom).not.toHaveBeenCalled()
    })
  })
})

describe('purgeOldLogs', () => {
  it('deletes old scan and deploy history entries', async () => {
    mockDb.deleteFrom.mockReturnValue(makeDeleteChain(5))

    const deleted = await purgeOldLogs(30)

    expect(deleted).toBe(10) // 5 scan + 5 deploy
    expect(mockDb.deleteFrom).toHaveBeenCalledTimes(2)
  })
})

describe('runScan - liste des environnements impossible à obtenir (« Sondage échoué »)', () => {
  const mockSendScanFailed = sendScanFailedNotification as ReturnType<typeof vi.fn>

  it.each([
    ['Portainer injoignable', new TypeError('fetch failed'), { kind: 'unreachable' }],
    ['clé API refusée', new Error('PORTAINER_AUTH_FAILED'), { kind: 'auth' }],
    ['erreur HTTP', new Error('PORTAINER_HTTP_ERROR_502'), { kind: 'http', status: 502 }],
  ])('%s → notification « Sondage échoué », pas de « Sondage terminé », erreur remontée', async (_label, error, reason) => {
    mockGetEnvironments.mockRejectedValue(error)

    await expect(runScan('cron', 'Scheduler')).rejects.toBe(error)

    expect(mockSendScanFailed).toHaveBeenCalledWith(reason)
    expect(mockSendScanNotification).not.toHaveBeenCalled()
  })

  it('sondage limité, clé API refusée (getEnvironment lève) → « Sondage échoué »', async () => {
    mockGetEnvironment.mockRejectedValue(new Error('PORTAINER_AUTH_FAILED'))

    await expect(runScan('manual', 'alice', 42)).rejects.toThrow('PORTAINER_AUTH_FAILED')

    expect(mockSendScanFailed).toHaveBeenCalledWith({ kind: 'auth' })
    expect(mockSendScanNotification).not.toHaveBeenCalled()
  })

  it('le verrou de sondage est libéré après l\'échec (le sondage suivant peut démarrer)', async () => {
    mockGetEnvironments.mockRejectedValueOnce(new TypeError('fetch failed'))
    await expect(runScan('cron', 'Scheduler')).rejects.toThrow('fetch failed')

    mockGetEnvironments.mockResolvedValue([])
    await expect(runScan('cron', 'Scheduler')).resolves.toMatchObject({ scanned: 0 })
  })
})

