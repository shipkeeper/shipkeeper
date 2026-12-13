import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import '../i18n'
import type { Stack } from '../../../shared/types'

// E022 : un environnement dont Portainer ne livre pas la liste des stacks s'affiche en erreur, jamais
// comme un environnement vide (« Aucune stack trouvée ») - avant 2026-11-08, GET /api/stacks
// renvoyait 200 [] dans ce cas.

const h = vi.hoisted(() => {
  class StacksReadFailedError extends Error {}
  return {
    StacksReadFailedError,
    selectedEnvId: null as number | null,
    single: { data: undefined as Stack[] | undefined, isPending: false, error: null as Error | null },
    all: [] as { data: Stack[] | undefined; isPending: boolean; isError: boolean; error: Error | null }[],
  }
})

vi.mock('../stores/auth', () => ({
  useAuthStore: (selector: (s: { user: { role: string } }) => unknown) => selector({ user: { role: 'operator' } }),
}))

vi.mock('../stores/dashboard', () => ({
  useDashboardStore: (selector: (s: { selectedEnvId: number | null; setSelectedEnvId: () => void }) => unknown) =>
    selector({ selectedEnvId: h.selectedEnvId, setSelectedEnvId: vi.fn() }),
}))

vi.mock('../hooks/useEnvironments', () => ({
  useEnvironments: () => ({
    data: [
      { id: 6, name: 'host-b', status: 1, url: '', stackCount: 8 },
      { id: 7, name: 'host-c', status: 1, url: '', stackCount: 11 },
    ],
    isPending: false,
    isError: false,
  }),
}))

vi.mock('../hooks/useStacks', () => ({
  StacksReadFailedError: h.StacksReadFailedError,
  useStacks: () => h.single,
  useAllStacks: () => h.all,
}))

vi.mock('../hooks/useScan', () => ({
  useScan: () => ({ scan: vi.fn(), isRunning: false, lastScanAt: '2026-11-08T08:22:00Z', isScanStatusLoading: false }),
}))

vi.mock('../lib/api', () => ({ apiFetch: vi.fn() }))

vi.mock('../components/dashboard/StackCard', () => ({
  StackCard: ({ stack }: { stack: Stack }) => <div data-testid="stack-card">{stack.name}</div>,
}))

import { Dashboard } from './Dashboard'

const READ_FAILED = /Impossible de lire les stacks de cet environnement dans Portainer/

function stack(name: string, environmentId: number): Stack {
  return {
    id: 1, name, environmentId, environmentName: '', status: 'up-to-date', images: [], isShipKeeper: false,
    isExcluded: false, isManaged: true, gitManaged: false, hoistable: false, hoistBlocker: null, checkedAt: null,
  }
}

describe('Dashboard - liste des stacks illisible dans Portainer (E022)', () => {
  beforeEach(() => {
    h.selectedEnvId = null
    h.single = { data: undefined, isPending: false, error: null }
    h.all = []
  })

  it('un environnement sélectionné illisible → erreur explicite, pas « Aucune stack trouvée »', () => {
    h.selectedEnvId = 6
    h.single = { data: undefined, isPending: false, error: new h.StacksReadFailedError('STACKS_READ_FAILED') }

    render(<Dashboard />)

    expect(screen.getByRole('alert')).toHaveTextContent(READ_FAILED)
    expect(screen.queryByText('Aucune stack trouvée')).not.toBeInTheDocument()
  })

  it('tous les environnements : l\'environnement illisible affiche son erreur, les autres leurs stacks', () => {
    h.all = [
      { data: undefined, isPending: false, isError: true, error: new h.StacksReadFailedError('STACKS_READ_FAILED') },
      { data: [stack('readur', 7)], isPending: false, isError: false, error: null },
    ]

    render(<Dashboard />)

    expect(screen.getByText('host-b')).toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent(READ_FAILED)
    expect(screen.getByTestId('stack-card')).toHaveTextContent('readur')
    expect(screen.queryByText('Aucune stack trouvée')).not.toBeInTheDocument()
  })

  it('environnement lu et réellement vide → « Aucune stack trouvée », aucune erreur', () => {
    h.selectedEnvId = 7
    h.single = { data: [], isPending: false, error: null }

    render(<Dashboard />)

    expect(screen.getByText('Aucune stack trouvée')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })
})
