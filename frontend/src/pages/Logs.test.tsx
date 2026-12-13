import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import '../i18n'

interface MockUser { role: string }
let mockUser: MockUser | null = { role: 'viewer' }

vi.mock('../stores/auth', () => ({
  useAuthStore: (selector: (s: { user: MockUser | null }) => unknown) => selector({ user: mockUser }),
}))

vi.mock('../hooks/useEnvironments', () => ({
  useEnvironments: () => ({ data: [], isPending: false, isError: false }),
}))

const purgeMock = vi.fn()
vi.mock('../hooks/useLogs', () => ({
  useLogs: () => ({ data: [], isPending: false, isError: false }),
  useLogActors: () => ({ data: [] }),
  usePurgeLogs: () => ({ mutate: purgeMock, isPending: false, data: undefined }),
}))

import { Logs } from './Logs'

describe('Logs - purge button gating by role', () => {
  beforeEach(() => {
    purgeMock.mockClear()
  })

  it('hides the purge button for viewer and triggers no mutation', () => {
    mockUser = { role: 'viewer' }
    render(<Logs />)
    expect(screen.queryByText('logs.purge', { exact: false })).not.toBeInTheDocument()
    expect(purgeMock).not.toHaveBeenCalled()
  })

  it('hides the purge button for operator', () => {
    mockUser = { role: 'operator' }
    render(<Logs />)
    expect(screen.queryByRole('button', { name: /purge/i })).not.toBeInTheDocument()
  })

  it('shows the purge button for admin', () => {
    mockUser = { role: 'admin' }
    render(<Logs />)
    expect(screen.getByRole('button', { name: /purge/i })).toBeInTheDocument()
  })
})
