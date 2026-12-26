import { describe, it, expect, vi, beforeEach } from 'vitest'
import { act, render, screen, fireEvent } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import '../../i18n'
import { PortainerBanner } from './PortainerBanner'
import { useAuthStore } from '../../stores/auth'
import type { Role } from '../../../../shared/types'

vi.mock('../../lib/api', () => ({
  apiFetch: vi.fn(),
}))

import { apiFetch } from '../../lib/api'

function jsonResponse(body: unknown) {
  return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) } as unknown as Response)
}

const STATUS_DEFAULTS = {
  checkedAt: '2026-10-24T10:00:00.000Z',
  version: '2.45.2',
  compatible: true,
  maintained: true,
  minimumRequired: '2.27.0',
  maintainedLines: [{ line: '2.39', endOfSupport: '2026-11' }, { line: '2.45', endOfSupport: '2027-05' }],
}

function signIn(role: Role) {
  useAuthStore.setState({
    user: { id: 'u1', username: 'test', role, createdAt: '2026-10-24T10:00:00.000Z', updatedAt: '2026-10-24T10:00:00.000Z' },
    isAuthenticated: true,
  })
}

function renderBanner() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const utils = render(
    <QueryClientProvider client={queryClient}>
      <PortainerBanner />
    </QueryClientProvider>
  )
  // Attend l'état résolu de la requête et son rendu, pour qu'une absence de bandeau soit prouvée
  // sur l'état final, sans dépendre d'un délai.
  const settled = async () => {
    await vi.waitFor(() => { expect(queryClient.getQueryData(['portainer-status'])).toBeDefined() })
    await act(async () => { await Promise.resolve() })
  }
  return { ...utils, settled }
}

describe('PortainerBanner - mode dégradé alimenté par l\'état du backend', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    signIn('operator')
  })

  it.each([
    { status: 'unreachable', text: /Portainer est injoignable/ },
    { status: 'auth_failed', text: /Portainer refuse l'authentification/ },
    { status: 'too_old', text: /Portainer 2\.45\.2 détecté/ },
  ])('$status → bandeau rouge persistant avec « Réessayer »', async ({ status, text }) => {
    vi.mocked(apiFetch).mockImplementation(() => jsonResponse({ ...STATUS_DEFAULTS, status }))
    renderBanner()

    expect(await screen.findByRole('alert')).toHaveTextContent(text)
    expect(screen.getByRole('button', { name: 'Réessayer' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /fermer/i })).not.toBeInTheDocument()
  })

  it('ok → aucun bandeau', async () => {
    vi.mocked(apiFetch).mockImplementation(() => jsonResponse({ ...STATUS_DEFAULTS, status: 'ok' }))
    const { settled } = renderBanner()

    await settled()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('« Réessayer » → POST /recheck, et le bandeau disparaît quand Portainer est de retour', async () => {
    vi.mocked(apiFetch).mockImplementation((input: string) =>
      jsonResponse(input === '/api/portainer/status/recheck'
        ? { ...STATUS_DEFAULTS, status: 'ok', checkedAt: '2026-10-24T10:01:00.000Z' }
        : { ...STATUS_DEFAULTS, status: 'unreachable' })
    )
    renderBanner()

    fireEvent.click(await screen.findByRole('button', { name: 'Réessayer' }))

    await vi.waitFor(() => { expect(screen.queryByRole('alert')).not.toBeInTheDocument() })
    expect(apiFetch).toHaveBeenCalledWith('/api/portainer/status/recheck', { method: 'POST' })
  })

  // La route est réservée à l'Operator (403 pour un Viewer) : le bouton n'est pas proposé, le bandeau reste affiché.
  it('Viewer → bandeau rouge affiché, sans « Réessayer »', async () => {
    signIn('viewer')
    vi.mocked(apiFetch).mockImplementation(() => jsonResponse({ ...STATUS_DEFAULTS, status: 'unreachable' }))
    renderBanner()

    expect(await screen.findByRole('alert')).toHaveTextContent(/Portainer est injoignable/)
    expect(screen.queryByRole('button', { name: 'Réessayer' })).not.toBeInTheDocument()
  })

  it('Admin → « Réessayer » proposé', async () => {
    signIn('admin')
    vi.mocked(apiFetch).mockImplementation(() => jsonResponse({ ...STATUS_DEFAULTS, status: 'unreachable' }))
    renderBanner()

    expect(await screen.findByRole('button', { name: 'Réessayer' })).toBeInTheDocument()
  })
})

describe('PortainerBanner - bandeaux de version et priorité d\'affichage', () => {
  function mockBackend(status: string, version: Record<string, unknown>) {
    vi.mocked(apiFetch).mockImplementation(() => jsonResponse({ ...STATUS_DEFAULTS, status, ...version }))
  }

  beforeEach(() => {
    vi.clearAllMocks()
    sessionStorage.clear()
  })

  it('trop ancienne → bandeau rouge persistant avec la version détectée et la version minimale', async () => {
    mockBackend('too_old', { version: '2.20.0', compatible: false, maintained: false })
    renderBanner()

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Portainer 2.20.0 détecté, version minimale requise 2.27.0. Le hissage est désactivé.'
    )
    expect(screen.queryByRole('button', { name: 'Fermer' })).not.toBeInTheDocument()
  })

  it('un seul appel suffit : état et version arrivent ensemble, plus de /api/portainer/version', async () => {
    mockBackend('too_old', { version: '2.20.0', compatible: false, maintained: false })
    renderBanner()

    await screen.findByRole('alert')
    expect(vi.mocked(apiFetch).mock.calls.map(call => call[0])).toEqual(['/api/portainer/status'])
  })

  it('injoignable prime sur trop ancienne : un seul bandeau, celui du mode dégradé', async () => {
    mockBackend('unreachable', { version: '2.20.0', compatible: false, maintained: false })
    renderBanner()

    expect(await screen.findByRole('alert')).toHaveTextContent(/Portainer est injoignable/)
    expect(screen.getAllByRole('alert')).toHaveLength(1)
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
  })

  it('clé refusée + version non maintenue : seul le bandeau rouge 401 est affiché', async () => {
    mockBackend('auth_failed', { version: '2.33.6', compatible: true, maintained: false })
    renderBanner()

    expect(await screen.findByRole('alert')).toHaveTextContent(/refuse l'authentification/)
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
  })

  it('non maintenue → bandeau ambre avec les versions maintenues, fermable pour la session', async () => {
    mockBackend('ok', { version: '2.33.6', compatible: true, maintained: false })
    const { unmount } = renderBanner()

    const banner = await screen.findByRole('status')
    expect(banner).toHaveTextContent(
      "Portainer 2.33.6 n'est plus maintenu par l'éditeur (fin de support). Versions maintenues : 2.39, 2.45. Le hissage reste possible."
    )
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Fermer' }))
    expect(screen.queryByRole('status')).not.toBeInTheDocument()

    // Même session (nouveau montage, ex. changement de page) : reste fermé.
    unmount()
    const { settled } = renderBanner()
    await settled()
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
  })

  it('fermé pour une version, réapparaît pour une autre version non maintenue', async () => {
    sessionStorage.setItem('shipkeeper.portainerUnmaintainedDismissed', '2.33.6')
    mockBackend('ok', { version: '2.44.1', compatible: true, maintained: false })
    renderBanner()

    expect(await screen.findByRole('status')).toHaveTextContent(/Portainer 2\.44\.1/)
  })

  it('compatible et maintenue → aucun bandeau', async () => {
    mockBackend('ok', { version: '2.45.2', compatible: true, maintained: true })
    const { settled } = renderBanner()

    await settled()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
  })
})
