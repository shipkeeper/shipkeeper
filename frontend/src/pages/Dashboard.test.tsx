import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import '../i18n'
import type { Stack } from '../../../shared/types'

interface MockUser { role: string }
let mockUser: MockUser | null = { role: 'viewer' }

vi.mock('../stores/auth', () => ({
  useAuthStore: (selector: (s: { user: MockUser | null }) => unknown) => selector({ user: mockUser }),
}))

vi.mock('../stores/dashboard', () => ({
  useDashboardStore: (selector: (s: { selectedEnvId: number | null; setSelectedEnvId: () => void }) => unknown) =>
    selector({ selectedEnvId: null, setSelectedEnvId: vi.fn() }),
}))

const stack: Stack = {
  id: 1,
  name: 'my-stack',
  environmentId: 1,
  environmentName: 'staging',
  status: 'update-available',
  images: [],
  isShipKeeper: false,
  isExcluded: false,
  isManaged: true,
  gitManaged: false,
  hoistable: true,
  hoistBlocker: null,
  checkedAt: null,
}

vi.mock('../hooks/useEnvironments', () => ({
  useEnvironments: () => ({
    data: [{ id: 1, name: 'staging', status: 1, url: '', stackCount: 1 }],
    isPending: false,
    isError: false,
  }),
}))

vi.mock('../hooks/useStacks', () => ({
  useStacks: () => ({ data: undefined, isPending: false }),
  useAllStacks: () => [{ data: [stack], isPending: false, isError: false }],
}))

vi.mock('../hooks/useScan', () => ({
  useScan: () => ({ scan: vi.fn(), isRunning: false, lastScanAt: '2026-01-01T00:00:00Z', isScanStatusLoading: false }),
}))

const apiFetchMock = vi.fn()
vi.mock('../lib/api', () => ({
  apiFetch: apiFetchMock,
}))

vi.mock('../components/dashboard/StackCard', () => ({
  StackCard: ({ canDeploy }: { canDeploy: boolean }) => (
    <div data-testid="stack-card" data-can-deploy={canDeploy ? 'true' : 'false'}>
      {canDeploy ? 'HOIST_VISIBLE' : 'HOIST_HIDDEN'}
    </div>
  ),
}))

import { Dashboard } from './Dashboard'

describe('Dashboard - hoist gating by role', () => {
  beforeEach(() => {
    apiFetchMock.mockClear()
  })

  it('hides the hoist affordance for viewer and triggers no mutation', () => {
    mockUser = { role: 'viewer' }
    render(<Dashboard />)
    expect(screen.getByTestId('stack-card')).toHaveAttribute('data-can-deploy', 'false')
    expect(screen.getByText('HOIST_HIDDEN')).toBeInTheDocument()
    expect(apiFetchMock).not.toHaveBeenCalled()
  })

  it('shows the hoist affordance for operator', () => {
    mockUser = { role: 'operator' }
    render(<Dashboard />)
    expect(screen.getByTestId('stack-card')).toHaveAttribute('data-can-deploy', 'true')
  })

  it('shows the hoist affordance for admin', () => {
    mockUser = { role: 'admin' }
    render(<Dashboard />)
    expect(screen.getByTestId('stack-card')).toHaveAttribute('data-can-deploy', 'true')
  })
})
