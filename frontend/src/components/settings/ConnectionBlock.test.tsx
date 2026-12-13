import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import '../../i18n'
import { ConnectionBlock } from './ConnectionBlock'
import { LLMBlock } from './LLMBlock'

const currentRole: { value: string } = { value: 'viewer' }

vi.mock('../../stores/auth', () => ({
  useAuthStore: (selector: (s: { user: { id: string; role: string } | null }) => unknown) =>
    selector({ user: { id: 'u1', role: currentRole.value } }),
}))

const apiFetchMock = vi.fn()
vi.mock('../../lib/api', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args) as unknown,
}))

function renderWithQuery(ui: React.ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>)
}

beforeEach(() => {
  apiFetchMock.mockReset()
  apiFetchMock.mockResolvedValue({
    ok: true,
    json: () =>
      Promise.resolve({
        portainer: 'connected',
        ntfy: 'connected',
        dockerhub: 'error',
        llm: 'not_configured',
        airflow: 'not_configured',
      }),
  })
})

describe('ConnectionBlock - statuts selon le rôle', () => {
  it('viewer : n\'appelle pas /api/health/status et affiche le message de rôle au lieu des statuts', () => {
    currentRole.value = 'viewer'

    renderWithQuery(<ConnectionBlock />)

    expect(apiFetchMock).not.toHaveBeenCalled()
    expect(screen.getByText(/visible à partir du rôle opérateur/i)).toBeInTheDocument()
    expect(screen.queryByText('Non configuré')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Configurer' })).not.toBeInTheDocument()
    expect(screen.getByText('ntfy')).toBeInTheDocument()
  })

  it('operator : appelle l\'endpoint et affiche les statuts', async () => {
    currentRole.value = 'operator'

    renderWithQuery(<ConnectionBlock />)

    expect(await screen.findAllByText('Connecté')).toHaveLength(2)
    expect(apiFetchMock).toHaveBeenCalledWith('/api/health/status')
    expect(screen.getByText('Erreur')).toBeInTheDocument()
    expect(screen.queryByText(/visible à partir du rôle opérateur/i)).not.toBeInTheDocument()
  })

  it('aucune ligne LLM : résumés désactivés jusqu\'à la V2', async () => {
    currentRole.value = 'operator'

    renderWithQuery(<ConnectionBlock />)

    expect(await screen.findByText('Erreur')).toBeInTheDocument()
    expect(screen.queryByText('LLM')).not.toBeInTheDocument()
  })

  it('aucune ligne Airflow : retiré de la V1 (T11)', async () => {
    currentRole.value = 'operator'

    renderWithQuery(<ConnectionBlock />)

    expect(await screen.findByText('Erreur')).toBeInTheDocument()
    expect(screen.queryByText('Airflow')).not.toBeInTheDocument()
  })
})

describe('LLMBlock - bouton Configurer selon le rôle', () => {
  it('viewer : pas de bouton Configurer (statut inconnu)', () => {
    currentRole.value = 'viewer'

    renderWithQuery(<LLMBlock />)

    expect(apiFetchMock).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: 'Configurer' })).not.toBeInTheDocument()
  })

  it('operator : bouton Configurer quand le LLM n\'est pas configuré', async () => {
    currentRole.value = 'operator'

    renderWithQuery(<LLMBlock />)

    expect(await screen.findByRole('button', { name: 'Configurer' })).toBeInTheDocument()
  })
})
