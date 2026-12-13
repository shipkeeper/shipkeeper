import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest'
import { render, screen, fireEvent, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import '../../i18n'
import { StackCard } from './StackCard'
import { ToastContainer, useToastStore } from '../ui/Toast'
import { useJobStatus } from '../../hooks/useJobStatus'
import type { Stack, DeployJobStatusResponse } from '../../../../shared/types'
import { makeImageInfo } from '../../../../shared/imageInfo.fixture'

vi.mock('../../lib/api', () => ({
  apiFetch: vi.fn(),
}))

vi.mock('../../hooks/useJobStatus', () => ({
  useJobStatus: vi.fn(),
}))

import { apiFetch } from '../../lib/api'

function makeStack(overrides: Partial<Stack> = {}): Stack {
  return {
    id: 1,
    name: 'myapp',
    environmentId: 1,
    environmentName: 'Prod',
    status: 'update-available',
    images: [makeImageInfo({ localDigest: 'sha256:a', remoteDigest: 'sha256:b', hasUpdate: true })],
    isShipKeeper: false,
    isExcluded: false,
    isManaged: true,
    gitManaged: false,
    hoistable: true,
    hoistBlocker: null,
    checkedAt: null,
    ...overrides,
  }
}

// La relecture de la fin de l'attente (refetch) rend l'état courant du mock ; gardée pour que les tests l'observent.
type RefetchMock = Mock<() => Promise<{ data: DeployJobStatusResponse | undefined; isError: boolean }>>
let currentRefetch: RefetchMock = vi.fn()
function mockJobStatusResult(data: DeployJobStatusResponse | undefined, isError = false) {
  currentRefetch = vi.fn(() => Promise.resolve({ data, isError }))
  vi.mocked(useJobStatus).mockReturnValue({ data, isError, refetch: currentRefetch } as unknown as ReturnType<typeof useJobStatus>)
}

function lastJobStatusResult(): { refetch: RefetchMock } {
  return { refetch: currentRefetch }
}

const JOB_ID = '6f1c2b0a-3d4e-4f5a-8b9c-0d1e2f3a4b5c'
const WAIT_SECONDS = 180
const SESSION_KEY = 'shipkeeper:hoist:1:1'

function jobResponse(status: DeployJobStatusResponse['status'], code: DeployJobStatusResponse['code'] = null): DeployJobStatusResponse {
  return { status, code, updatedAt: new Date().toISOString(), deadlineAt: new Date(Date.now() + 23 * 60_000).toISOString() }
}

function renderCard(stack: Stack) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const makeTree = () => (
    <QueryClientProvider client={queryClient}>
      <StackCard stack={stack} canDeploy={true} />
      <ToastContainer />
    </QueryClientProvider>
  )
  const utils = render(makeTree())
  // useJobStatus is mocked - changing its return value doesn't itself trigger a re-render, so
  // tests force one after updating the mock via forceUpdate(). A *new* element must be passed
  // each time: reusing the same element reference makes React bail out of re-rendering
  // entirely (referentially identical props short-circuit reconciliation).
  const forceUpdate = () => { utils.rerender(makeTree()) }
  return { ...utils, queryClient, forceUpdate }
}

// Réponses par URL : état Portainer d'un côté, résultat du redéploiement de l'autre.
function mockApi(portainerStatus: string, redeployResponse?: { status: number; body: unknown }) {
  vi.mocked(apiFetch).mockImplementation((input: string) => {
    if (input === '/api/portainer/status') {
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({
          status: portainerStatus,
          checkedAt: '2026-10-24T10:00:00.000Z',
          version: '2.20.0',
          compatible: false,
          maintained: false,
          minimumRequired: '2.27.0',
          maintainedLines: [],
        }),
      } as unknown as Response)
    }
    const { status, body } = redeployResponse ?? { status: 200, body: { jobId: JOB_ID, waitSeconds: WAIT_SECONDS } }
    return Promise.resolve({ ok: status < 400, status, json: () => Promise.resolve(body) } as unknown as Response)
  })
}

async function clickHoistAndAwaitJobId() {
  const button = screen.getByRole('button', { name: /hisser|hoist/i })
  await act(async () => {
    fireEvent.click(button)
    // Advancing past the 800ms launching->crane timer also gives the fire-and-forget
    // mutateAsync microtask chain (real React Query mutation over a mocked apiFetch)
    // enough ticks to resolve and call setJobId before assertions run.
    await vi.advanceTimersByTimeAsync(900)
  })
}

describe('StackCard - deploy state machine', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    // useToastStore is a module-level singleton - without this, toasts added by an earlier
    // test (duration: 0 error toasts never auto-dismiss) leak into the next test's DOM.
    useToastStore.setState({ toasts: [] })
    sessionStorage.clear()
    mockJobStatusResult(undefined, false)
    mockApi('ok')
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.clearAllMocks()
    vi.restoreAllMocks()
  })

  it('success: shows anchored state then reactivates the hoist button', async () => {
    const { forceUpdate } = renderCard(makeStack())
    await clickHoistAndAwaitJobId()

    mockJobStatusResult({ status: 'success', code: null, updatedAt: new Date().toISOString(), deadlineAt: new Date(Date.now() + 180_000).toISOString() })
    await act(async () => { forceUpdate(); await vi.advanceTimersByTimeAsync(0) })

    const anchoredText = screen.getByText('Stack ancrée')
    expect(anchoredText).toBeInTheDocument()
    expect(anchoredText).toHaveClass('text-badge-ok-fg')

    await act(async () => { await vi.advanceTimersByTimeAsync(3000) })

    expect(screen.getByRole('button', { name: /hisser|hoist/i })).not.toBeDisabled()
  })

  it('error normal: shows the error toast then reactivates the hoist button', async () => {
    const { forceUpdate } = renderCard(makeStack())
    await clickHoistAndAwaitJobId()

    mockJobStatusResult({ status: 'error', code: null, updatedAt: new Date().toISOString(), deadlineAt: new Date(Date.now() + 180_000).toISOString() })
    await act(async () => { forceUpdate(); await vi.advanceTimersByTimeAsync(0) })

    expect(screen.getByText('Échec du hissage de myapp')).toBeInTheDocument()

    await act(async () => { await vi.advanceTimersByTimeAsync(500) })

    expect(screen.getByRole('button', { name: /hisser|hoist/i })).not.toBeDisabled()
  })

  it.each([
    ['unknown', 'E027', 'Hissage de myapp : résultat inconnu. Vérifiez la stack dans Portainer.'],
    ['unknown', 'E009', "Hissage de myapp : Portainer a terminé, mais la nouvelle image n'est pas confirmée sur tous les conteneurs. Vérifiez la stack."],
    ['error', 'E024', 'Échec du hissage de myapp : Portainer signale une erreur de déploiement. Détail dans Portainer.'],
    ['error', 'E028', "Échec du hissage de myapp : un conteneur mis à jour s'est arrêté."],
  ] as const)('%s %s : toast nommé par le code du résultat, persistant, puis bouton réactivé', async (status, code, text) => {
    const { forceUpdate } = renderCard(makeStack())
    await clickHoistAndAwaitJobId()

    mockJobStatusResult({ status, code, updatedAt: new Date().toISOString(), deadlineAt: new Date(Date.now() + 180_000).toISOString() })
    await act(async () => { forceUpdate(); await vi.advanceTimersByTimeAsync(0) })

    expect(screen.getByText(text)).toBeInTheDocument()
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000) })
    expect(screen.getByText(text)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /hisser|hoist/i })).not.toBeDisabled()
  })

  // Après une fin error ou unknown, HISSER ne revient qu'avec la vue serveur relue : après un E024 la mise à jour reste
  // proposée, après un E028 (conteneur recréé sur la nouvelle image) elle ne l'est plus.
  it.each([
    ['error', 'E024'],
    ['unknown', 'E009'],
    ['error', 'E028'],
  ] as const)('%s %s : liste des stacks relue avant de réafficher HISSER', async (status, code) => {
    const { forceUpdate, queryClient } = renderCard(makeStack())
    await clickHoistAndAwaitJobId()
    let releaseRefetch: () => void = () => undefined
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries').mockImplementation(() => new Promise<void>(resolve => { releaseRefetch = resolve }))

    mockJobStatusResult(jobResponse(status, code))
    await act(async () => { forceUpdate(); await vi.advanceTimersByTimeAsync(0) })
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })

    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['stacks', 1] })
    expect(screen.queryByRole('button', { name: /hisser|hoist/i })).not.toBeInTheDocument()

    await act(async () => { releaseRefetch(); await vi.advanceTimersByTimeAsync(0) })

    expect(screen.getByRole('button', { name: /hisser|hoist/i })).not.toBeDisabled()
  })

  it('unknown E009 dont l\'échéance est déjà passée (verifying_since + T = heure de fin) : un seul toast, celui du code', async () => {
    const { forceUpdate } = renderCard(makeStack())
    await clickHoistAndAwaitJobId()

    mockJobStatusResult({ status: 'unknown', code: 'E009', updatedAt: new Date().toISOString(), deadlineAt: new Date(Date.now() - 1000).toISOString() })
    await act(async () => { forceUpdate(); await vi.advanceTimersByTimeAsync(0) })

    expect(screen.getByText("Hissage de myapp : Portainer a terminé, mais la nouvelle image n'est pas confirmée sur tous les conteneurs. Vérifiez la stack.")).toBeInTheDocument()
    expect(screen.queryByText("Impossible de suivre le déploiement - vérifiez l'état de la stack")).not.toBeInTheDocument()
    expect(useToastStore.getState().toasts).toHaveLength(1)
  })

  it('unknown sans code : toast « impossible de suivre », jamais celui du succès', async () => {
    const { forceUpdate } = renderCard(makeStack())
    await clickHoistAndAwaitJobId()

    mockJobStatusResult({ status: 'unknown', code: null, updatedAt: new Date().toISOString(), deadlineAt: new Date(Date.now() + 180_000).toISOString() })
    await act(async () => { forceUpdate(); await vi.advanceTimersByTimeAsync(0) })

    expect(screen.getByText("Impossible de suivre le hissage de myapp : vérifiez l'état de la stack")).toBeInTheDocument()
    expect(screen.queryByText('Stack ancrée')).not.toBeInTheDocument()
  })

  it('deploying puis verifying : toujours en cours, aucun toast, bouton masqué par l\'animation', async () => {
    const { forceUpdate } = renderCard(makeStack())
    await clickHoistAndAwaitJobId()

    for (const status of ['deploying', 'verifying'] as const) {
      mockJobStatusResult({ status, code: null, updatedAt: new Date().toISOString(), deadlineAt: new Date(Date.now() + 23 * 60_000).toISOString() })
      await act(async () => { forceUpdate(); await vi.advanceTimersByTimeAsync(5000) })
    }

    expect(useToastStore.getState().toasts).toEqual([])
    expect(screen.queryByRole('button', { name: /hisser|hoist/i })).not.toBeInTheDocument()
  })

  it('race 409: existing job in progress attaches to its poll instead of erroring - hoist button stays hidden behind the animation', async () => {
    mockApi('ok', { status: 409, body: { error: 'DEPLOY_IN_PROGRESS', jobId: 'existing-job' } })

    renderCard(makeStack())
    const button = screen.getByRole('button', { name: /hisser|hoist/i })
    await act(async () => {
      fireEvent.click(button)
      // Same 900ms as clickHoistAndAwaitJobId - enough ticks for the mutateAsync microtask
      // chain to resolve and call setJobId('existing-job'), no exception involved this time.
      await vi.advanceTimersByTimeAsync(900)
    })

    // Attached to the existing job's poll (useJobStatus called with its jobId) - not
    // rejected as an error, and no raw error-code text ever rendered. deployState never
    // reset to 'idle' (the catch that used to do that is never reached), so the hoist
    // button stays replaced by the in-flight animation overlay, same as a normal deploy.
    expect(vi.mocked(useJobStatus).mock.calls.some(call => call[0] === 'existing-job')).toBe(true)
    expect(screen.queryByText('DEPLOY_IN_PROGRESS')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /hisser|hoist/i })).not.toBeInTheDocument()
  })

  it('isError: a broken poll (network/404/500) exits immediately to statusUnknown, toasts, and reactivates the hoist button', async () => {
    const { forceUpdate } = renderCard(makeStack())
    await clickHoistAndAwaitJobId()

    mockJobStatusResult(undefined, true)
    await act(async () => { forceUpdate(); await vi.advanceTimersByTimeAsync(0) })

    expect(screen.getByText('Statut inconnu')).toBeInTheDocument()
    expect(screen.getByText("Impossible de suivre le hissage de myapp : vérifiez l'état de la stack")).toBeInTheDocument()

    await act(async () => { await vi.advanceTimersByTimeAsync(500) })

    expect(screen.getByRole('button', { name: /hisser|hoist/i })).not.toBeDisabled()
  })

  it('fin de l\'attente (waitSeconds après le clic), serveur encore en deploying : statut relu, toast neutre nommant la stack, la carte cesse d\'attendre et relit la vue serveur', async () => {
    const { forceUpdate, queryClient } = renderCard(makeStack())
    // Relecture de la vue serveur qui prend du temps, comme une vraie requête.
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries').mockImplementation(() => new Promise(resolve => { setTimeout(resolve, 300) }))
    await clickHoistAndAwaitJobId()
    mockJobStatusResult(jobResponse('deploying'))
    await act(async () => { forceUpdate(); await vi.advanceTimersByTimeAsync(0) })

    // Avant la fin de l'attente : rien.
    await act(async () => { await vi.advanceTimersByTimeAsync((WAIT_SECONDS - 2) * 1000) })
    expect(useToastStore.getState().toasts).toEqual([])
    const { refetch } = lastJobStatusResult()
    expect(refetch).not.toHaveBeenCalled()

    await act(async () => { await vi.advanceTimersByTimeAsync(2000) })
    await act(async () => { await vi.advanceTimersByTimeAsync(300) })

    expect(refetch).toHaveBeenCalledTimes(1)
    expect(screen.getByText('Hissage de myapp toujours en cours côté serveur : résultat dans les journaux et par notification.')).toBeInTheDocument()
    expect(screen.queryByText('Statut inconnu')).not.toBeInTheDocument()
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['stacks', 1] })
    expect(vi.mocked(useJobStatus).mock.lastCall?.[0]).toBeNull()
    expect(sessionStorage.getItem(SESSION_KEY)).toBeNull()
    // La carte revient au repos : HISSER réapparaît, désactivé ou non selon la vue serveur relue (blocage deploying).
    expect(screen.getByRole('button', { name: /hisser|hoist/i })).toBeInTheDocument()
  })

  it('fin de l\'attente, statut relu terminal : toast du résultat seulement, jamais le toast neutre', async () => {
    const { forceUpdate } = renderCard(makeStack())
    await clickHoistAndAwaitJobId()
    mockJobStatusResult(jobResponse('verifying'))
    await act(async () => { forceUpdate(); await vi.advanceTimersByTimeAsync(0) })
    const { refetch } = lastJobStatusResult()
    refetch.mockImplementation(() => {
      mockJobStatusResult(jobResponse('unknown', 'E027'))
      return Promise.resolve({ data: jobResponse('unknown', 'E027'), isError: false })
    })

    await act(async () => { await vi.advanceTimersByTimeAsync(WAIT_SECONDS * 1000) })
    await act(async () => { forceUpdate(); await vi.advanceTimersByTimeAsync(0) })

    expect(screen.getByText('Hissage de myapp : résultat inconnu. Vérifiez la stack dans Portainer.')).toBeInTheDocument()
    expect(screen.queryByText(/toujours en cours côté serveur/)).not.toBeInTheDocument()
  })

  it('démontage avant la fin de l\'attente : le minuteur est annulé, ni toast ni mise à jour après coup', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { forceUpdate, unmount } = renderCard(makeStack())
    await clickHoistAndAwaitJobId()
    mockJobStatusResult(jobResponse('running'))
    await act(async () => { forceUpdate(); await vi.advanceTimersByTimeAsync(0) })

    unmount()
    await act(async () => { await vi.advanceTimersByTimeAsync(WAIT_SECONDS * 1000) })

    expect(errorSpy).not.toHaveBeenCalled()
    expect(useToastStore.getState().toasts).toHaveLength(0)
  })

  it.each([
    ['E018', "Hissage de myapp annulé : impossible de lire la stack dans Portainer. Rien n'a été envoyé."],
    ['E019', 'Hissage de myapp annulé : stack déployée depuis Git. Redéployez-la depuis Portainer.'],
    ['E020', "Hissage de myapp refusé : stack exclue, mise à jour manuelle requise. Rien n'a été envoyé."],
    ['E021', "Hissage de myapp refusé : image construite localement, le téléchargement échouerait. Rien n'a été envoyé."],
  ] as const)('refus au démarrage du job (%s) : toast nommé par le code', async (code, text) => {
    const { forceUpdate } = renderCard(makeStack())
    await clickHoistAndAwaitJobId()

    mockJobStatusResult(jobResponse('error', code))
    await act(async () => { forceUpdate(); await vi.advanceTimersByTimeAsync(0) })

    expect(screen.getByText(text)).toBeInTheDocument()
  })

  it('interrupted : toast « interrompu avant l\'envoi » nommant la stack', async () => {
    const { forceUpdate } = renderCard(makeStack())
    await clickHoistAndAwaitJobId()

    mockJobStatusResult(jobResponse('interrupted'))
    await act(async () => { forceUpdate(); await vi.advanceTimersByTimeAsync(0) })

    expect(screen.getByText("Hissage de myapp interrompu avant l'envoi : rien n'a été modifié.")).toBeInTheDocument()
  })

  it('succès : toast nommant la stack, 6 s puis retiré, fermable par un bouton au libellé traduit', async () => {
    const { forceUpdate } = renderCard(makeStack())
    await clickHoistAndAwaitJobId()

    mockJobStatusResult(jobResponse('success'))
    await act(async () => { forceUpdate(); await vi.advanceTimersByTimeAsync(0) })

    expect(screen.getByText('myapp ancrée avec succès')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Fermer' })).toBeInTheDocument()
    await act(async () => { await vi.advanceTimersByTimeAsync(5900) })
    expect(screen.getByText('myapp ancrée avec succès')).toBeInTheDocument()
    await act(async () => { await vi.advanceTimersByTimeAsync(200) })
    expect(screen.queryByText('myapp ancrée avec succès')).not.toBeInTheDocument()
  })

  it('le clic garde le job et la fin de l\'attente en sessionStorage ; un statut terminal les retire', async () => {
    const { forceUpdate } = renderCard(makeStack())
    const clickedAt = Date.now()
    await clickHoistAndAwaitJobId()

    expect(JSON.parse(sessionStorage.getItem(SESSION_KEY) ?? 'null')).toEqual({ jobId: JOB_ID, stopWaitingAt: clickedAt + WAIT_SECONDS * 1000 })

    mockJobStatusResult(jobResponse('error', 'E024'))
    await act(async () => { forceUpdate(); await vi.advanceTimersByTimeAsync(0) })

    expect(sessionStorage.getItem(SESSION_KEY)).toBeNull()
  })

  it('rechargement de la page en plein job : la carte reprend le sondage du job gardé, animation affichée, attente jusqu\'à l\'heure gardée', async () => {
    sessionStorage.setItem(SESSION_KEY, JSON.stringify({ jobId: JOB_ID, stopWaitingAt: Date.now() + 60_000 }))
    mockJobStatusResult(jobResponse('deploying'))

    renderCard(makeStack())
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })

    expect(vi.mocked(useJobStatus).mock.calls.some(call => call[0] === JOB_ID)).toBe(true)
    expect(screen.queryByRole('button', { name: /hisser|hoist/i })).not.toBeInTheDocument()
    await act(async () => { await vi.advanceTimersByTimeAsync(59_000) })
    expect(useToastStore.getState().toasts).toEqual([])
    await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
    expect(screen.getByText(/Hissage de myapp toujours en cours côté serveur/)).toBeInTheDocument()
  })

  it('rechargement après la fin de l\'attente : statut relu aussitôt', async () => {
    sessionStorage.setItem(SESSION_KEY, JSON.stringify({ jobId: JOB_ID, stopWaitingAt: Date.now() - 1000 }))
    mockJobStatusResult(jobResponse('verifying'))

    renderCard(makeStack())
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })

    expect(screen.getByText(/Hissage de myapp toujours en cours côté serveur/)).toBeInTheDocument()
  })

  it.each([
    ['illisible', 'pas du json'],
    ['d\'une autre forme', JSON.stringify({ jobId: 'pas-un-uuid', stopWaitingAt: 1 })],
  ])('valeur gardée %s : ignorée et retirée, la carte démarre au repos', (_label, raw) => {
    sessionStorage.setItem(SESSION_KEY, raw)

    renderCard(makeStack())

    expect(vi.mocked(useJobStatus).mock.calls.every(call => call[0] === null)).toBe(true)
    expect(screen.getByRole('button', { name: /hisser|hoist/i })).toBeInTheDocument()
    expect(sessionStorage.getItem(SESSION_KEY)).toBeNull()
  })

  it('sessionStorage qui lève (stockage bloqué) : la carte s\'affiche et le hissage suit son cours, seule la reprise est perdue', async () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new DOMException('blocked', 'SecurityError') })
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('blocked', 'SecurityError') })

    renderCard(makeStack())
    await clickHoistAndAwaitJobId()

    expect(vi.mocked(useJobStatus).mock.calls.some(call => call[0] === JOB_ID)).toBe(true)
  })
})

describe('StackCard - hissage selon l\'état Portainer du backend', () => {
  beforeEach(() => {
    useToastStore.setState({ toasts: [] })
    mockJobStatusResult(undefined, false)
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  it.each([
    { status: 'unreachable', reason: 'Hissage désactivé : Portainer est injoignable.' },
    { status: 'auth_failed', reason: "Hissage désactivé : Portainer refuse l'authentification." },
    { status: 'too_old', reason: 'Hissage désactivé : Portainer 2.20.0 détecté, version minimale requise 2.27.0.' },
  ])('Portainer $status → bouton HISSER désactivé avec infobulle', async ({ status, reason }) => {
    mockApi(status)
    renderCard(makeStack())

    const button = await screen.findByRole('button', { name: /hisser/i, description: reason })
    expect(button).toBeDisabled()
    expect(button.parentElement).toHaveAttribute('title', reason)
  })

  it('Portainer ok → bouton HISSER actif, sans infobulle', async () => {
    mockApi('ok')
    const { queryClient } = renderCard(makeStack())
    await vi.waitFor(() => { expect(queryClient.getQueryData(['portainer-status'])).toBeDefined() })

    const button = screen.getByRole('button', { name: /hisser/i })
    expect(button).not.toBeDisabled()
    expect(button.parentElement).not.toHaveAttribute('title')
  })

  it('stack déployée depuis Git → bouton HISSER désactivé avec infobulle, même si Portainer est ok', async () => {
    mockApi('ok')
    const { queryClient } = renderCard(makeStack({ gitManaged: true, hoistable: false, hoistBlocker: 'git-managed' }))
    await vi.waitFor(() => { expect(queryClient.getQueryData(['portainer-status'])).toBeDefined() })
    const reason = 'Stack déployée depuis Git : redéployez-la depuis Portainer'

    const button = screen.getByRole('button', { name: /hisser/i, description: reason })
    expect(button).toBeDisabled()
    expect(button.parentElement).toHaveAttribute('title', reason)
  })

  it('stack déployée depuis Git, Portainer injoignable → le motif Git reste affiché', async () => {
    mockApi('unreachable')
    const { queryClient } = renderCard(makeStack({ gitManaged: true, hoistable: false, hoistBlocker: 'git-managed' }))
    await vi.waitFor(() => { expect(queryClient.getQueryData(['portainer-status'])).toBeDefined() })

    const button = screen.getByRole('button', { name: /hisser/i })
    expect(button).toBeDisabled()
    expect(button.parentElement).toHaveAttribute('title', 'Stack déployée depuis Git : redéployez-la depuis Portainer')
  })

  it('stack exclue → bouton HISSER désactivé avec infobulle, même si Portainer est ok', async () => {
    mockApi('ok')
    const { queryClient } = renderCard(makeStack({ isExcluded: true, hoistable: false, hoistBlocker: 'excluded' }))
    await vi.waitFor(() => { expect(queryClient.getQueryData(['portainer-status'])).toBeDefined() })
    const reason = 'Stack exclue : mise à jour manuelle requise'

    const button = screen.getByRole('button', { name: /hisser/i, description: reason })
    expect(button).toBeDisabled()
    expect(button.parentElement).toHaveAttribute('title', reason)
  })

  it('statut agrégé error mais un service en mise à jour, hissable → bouton HISSER actif', async () => {
    mockApi('ok')
    const base = makeStack()
    const errored = { ...base.images[0], name: 'redis:7', hasUpdate: false, hasError: true, remoteDigest: null }
    const { queryClient } = renderCard(makeStack({ status: 'error', images: [errored, base.images[0]] }))
    await vi.waitFor(() => { expect(queryClient.getQueryData(['portainer-status'])).toBeDefined() })

    expect(screen.getByRole('button', { name: /hisser/i })).not.toBeDisabled()
  })

  it('hissage déjà en cours (blocage deploying) → bouton désactivé avec son motif', async () => {
    mockApi('ok')
    const { queryClient } = renderCard(makeStack({ hoistable: false, hoistBlocker: 'deploying' }))
    await vi.waitFor(() => { expect(queryClient.getQueryData(['portainer-status'])).toBeDefined() })
    const reason = 'Hissage en cours pour cette stack'

    const button = screen.getByRole('button', { name: /hisser/i, description: reason })
    expect(button).toBeDisabled()
  })

  it('image construite localement (blocage local-build) → bouton désactivé, infobulle explicative', async () => {
    mockApi('ok')
    const { queryClient } = renderCard(makeStack({ status: 'local-unresolved', hoistable: false, hoistBlocker: 'local-build' }))
    await vi.waitFor(() => { expect(queryClient.getQueryData(['portainer-status'])).toBeDefined() })
    const reason = 'Image construite localement : le hissage échouerait au téléchargement. Ajoutez pull_policy: build au service ou redéployez depuis Portainer.'

    const button = screen.getByRole('button', { name: /hisser/i, description: reason })
    expect(button).toBeDisabled()
    expect(button.parentElement).toHaveAttribute('title', reason)
  })

  it('aucun service en mise à jour → pas de bouton HISSER, quel que soit le statut', () => {
    mockApi('ok')
    const base = makeStack()
    renderCard(makeStack({ status: 'error', hoistable: false, images: [{ ...base.images[0], hasUpdate: false, hasError: true }] }))

    expect(screen.queryByRole('button', { name: /hisser/i })).not.toBeInTheDocument()
  })

  it('une stack Git rendue hissable par le backend → bouton actif : seul hoistable décide', async () => {
    mockApi('ok')
    const { queryClient } = renderCard(makeStack({ gitManaged: true, hoistable: true }))
    await vi.waitFor(() => { expect(queryClient.getQueryData(['portainer-status'])).toBeDefined() })

    expect(screen.getByRole('button', { name: /hisser/i })).not.toBeDisabled()
  })

  it('le hissage part sans corps : le nom et l\'environnement ne sont jamais envoyés', async () => {
    mockApi('ok')
    const { queryClient } = renderCard(makeStack({ id: 42 }))
    await vi.waitFor(() => { expect(queryClient.getQueryData(['portainer-status'])).toBeDefined() })

    fireEvent.click(screen.getByRole('button', { name: /hisser/i }))

    await vi.waitFor(() => {
      expect(vi.mocked(apiFetch)).toHaveBeenCalledWith('/api/stacks/42/redeploy', { method: 'POST' })
    })
  })

  it.each([
    {
      title: '502 E018',
      response: { status: 502, body: { error: 'STACK_READ_FAILED', code: 'E018' } },
      toast: "Hissage de myapp annulé : lecture de la stack impossible, rien n'a été envoyé à Portainer",
    },
    {
      title: '500 générique',
      response: { status: 500, body: {} },
      toast: 'Hissage de myapp impossible à lancer, consultez les logs',
    },
    {
      title: '502 sans code connu',
      response: { status: 502, body: {} },
      toast: 'Hissage de myapp impossible à lancer, consultez les logs',
    },
  ])('$title → toast traduit, pas de suivi de job', async ({ response, toast }) => {
    mockApi('ok', response)
    const { queryClient } = renderCard(makeStack())
    await vi.waitFor(() => { expect(queryClient.getQueryData(['portainer-status'])).toBeDefined() })

    fireEvent.click(screen.getByRole('button', { name: /hisser/i }))

    expect(await screen.findByText(toast)).toBeInTheDocument()
    expect(screen.queryByText('Redeploy failed')).not.toBeInTheDocument()
    const jobStatusCalls = vi.mocked(useJobStatus).mock.calls
    expect(jobStatusCalls[jobStatusCalls.length - 1]?.[0]).toBeNull()
  })

  it('409 STACK_EXCLUDED → toast de refus, pas de suivi de job', async () => {
    mockApi('ok', { status: 409, body: { error: 'STACK_EXCLUDED', code: 'E020' } })
    const { queryClient } = renderCard(makeStack())
    await vi.waitFor(() => { expect(queryClient.getQueryData(['portainer-status'])).toBeDefined() })

    fireEvent.click(screen.getByRole('button', { name: /hisser/i }))

    expect(await screen.findByText('Hissage de myapp refusé : cette stack est exclue, mise à jour manuelle requise.')).toBeInTheDocument()
    const jobStatusCalls = vi.mocked(useJobStatus).mock.calls
    expect(jobStatusCalls[jobStatusCalls.length - 1]?.[0]).toBeNull()
  })

  it('409 LOCAL_BUILD (E021) → toast de refus, pas de suivi de job', async () => {
    mockApi('ok', { status: 409, body: { error: 'LOCAL_BUILD', code: 'E021' } })
    const { queryClient } = renderCard(makeStack())
    await vi.waitFor(() => { expect(queryClient.getQueryData(['portainer-status'])).toBeDefined() })

    fireEvent.click(screen.getByRole('button', { name: /hisser/i }))

    expect(await screen.findByText(/Hissage de myapp refusé : image construite localement/)).toBeInTheDocument()
    const jobStatusCalls = vi.mocked(useJobStatus).mock.calls
    expect(jobStatusCalls[jobStatusCalls.length - 1]?.[0]).toBeNull()
  })

  it('409 NOTHING_TO_HOIST (E029, état affiché périmé) → toast « aucune mise à jour », pas de suivi de job, liste des stacks relue', async () => {
    mockApi('ok', { status: 409, body: { error: 'NOTHING_TO_HOIST', code: 'E029' } })
    const { queryClient } = renderCard(makeStack())
    await vi.waitFor(() => { expect(queryClient.getQueryData(['portainer-status'])).toBeDefined() })
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries')

    fireEvent.click(screen.getByRole('button', { name: /hisser/i }))

    expect(await screen.findByText('Hissage de myapp refusé : aucune mise à jour à appliquer. Rien n\'a été envoyé.')).toBeInTheDocument()
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['stacks', 1] })
    const jobStatusCalls = vi.mocked(useJobStatus).mock.calls
    expect(jobStatusCalls[jobStatusCalls.length - 1]?.[0]).toBeNull()
  })

  it('409 HOIST_BLOCKED (état affiché périmé) → toast de refus, pas de suivi de job', async () => {
    mockApi('ok', { status: 409, body: { error: 'HOIST_BLOCKED', code: 'E001', portainerStatus: 'unreachable' } })
    const { queryClient } = renderCard(makeStack())
    await vi.waitFor(() => { expect(queryClient.getQueryData(['portainer-status'])).toBeDefined() })

    fireEvent.click(screen.getByRole('button', { name: /hisser/i }))

    expect(await screen.findByText("Hissage de myapp refusé : Portainer n'est pas disponible pour un redéploiement.")).toBeInTheDocument()
    const jobStatusCalls = vi.mocked(useJobStatus).mock.calls
    expect(jobStatusCalls[jobStatusCalls.length - 1]?.[0]).toBeNull()
  })
})

describe('StackCard - image absente du registre ou privée', () => {
  const WARNING = "Une image est absente du registre ou privée : le hissage échouera si Portainer n'y a pas accès."

  beforeEach(() => {
    useToastStore.setState({ toasts: [] })
    mockJobStatusResult(undefined, false)
    mockApi('ok')
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  it('une image absente et une autre en mise à jour → HISSER actif, avertissement sous le bouton', async () => {
    const base = makeStack()
    const absent = { ...base.images[0], name: 'shipkeeper:test', cacheKey: 'library/shipkeeper:test', hasUpdate: false, isUntracked: true, remoteDigest: null, untrackedReason: 'absent' as const }
    const { queryClient } = renderCard(makeStack({ images: [absent, base.images[0]] }))
    await vi.waitFor(() => { expect(queryClient.getQueryData(['portainer-status'])).toBeDefined() })

    expect(screen.getByRole('button', { name: /hisser/i })).toBeEnabled()
    expect(screen.getByText(WARNING)).toBeInTheDocument()
  })

  it('aucune image absente → aucun avertissement', async () => {
    const { queryClient } = renderCard(makeStack())
    await vi.waitFor(() => { expect(queryClient.getQueryData(['portainer-status'])).toBeDefined() })

    expect(screen.getByRole('button', { name: /hisser/i })).toBeEnabled()
    expect(screen.queryByText(WARNING)).not.toBeInTheDocument()
  })
})

describe('StackCard - wrap instead of clip on long names', () => {
  beforeEach(() => {
    mockJobStatusResult(undefined, false)
  })

  it('stack name wraps with break-words, not truncate', () => {
    renderCard(makeStack({ name: 'a-very-long-stack-name-that-should-wrap-instead-of-being-cut-off' }))

    const heading = screen.getByRole('heading', { level: 3 })
    expect(heading).toHaveClass('wrap-break-word')
    expect(heading).not.toHaveClass('truncate')
  })

  it('primary image name wraps with wrap-break-word', () => {
    const longName = 'registry.example.com/some/very/long/namespace/image-name:v1.2.3-a-long-tag'
    const defaultStack = makeStack()
    renderCard(makeStack({
      images: [{ ...defaultStack.images[0], name: longName, cacheKey: longName, currentTag: 'v1.2.3-a-long-tag' }],
    }))

    const imageName = screen.getByText(longName)
    expect(imageName).toHaveClass('wrap-break-word')
    expect(imageName).not.toHaveClass('truncate')
  })
})

describe('StackCard - « Vérifié via Docker Hub » (relais Docker Hub, stack à un service)', () => {
  beforeEach(() => mockJobStatusResult(undefined))

  it('image vérifiée via Docker Hub → mention sous l\'image', () => {
    renderCard(makeStack({
      images: [makeImageInfo({ name: 'docker.n8n.io/n8nio/n8n:latest', localDigest: 'sha256:a', remoteDigest: 'sha256:b', hasUpdate: true, verifiedVia: 'dockerhub' })],
    }))

    expect(screen.getByText('Vérifié via Docker Hub')).toBeInTheDocument()
  })

  it('image vérifiée par le registre de son nom → aucune mention', () => {
    renderCard(makeStack())

    expect(screen.queryByText('Vérifié via Docker Hub')).not.toBeInTheDocument()
  })
})

