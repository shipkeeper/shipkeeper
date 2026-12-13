import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Routes, Route } from 'react-router-dom'
import '../i18n'

interface MockUser { id: string; username: string; role: string }
let mockUser: MockUser | null = null

vi.mock('../stores/auth', () => ({
  useAuthStore: (selector: (s: { user: MockUser | null; setAuth: () => void; clearAuth: () => void }) => unknown) =>
    selector({ user: mockUser, setAuth: vi.fn(), clearAuth: vi.fn() }),
}))

import { ProtectedRoute } from './ProtectedRoute'

function renderAt(path: string, minRole?: 'admin' | 'operator' | 'viewer') {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/login" element={<div>Login Page</div>} />
        <Route path="/" element={<div>Home Page</div>} />
        <Route
          path="/admin"
          element={
            <ProtectedRoute minRole={minRole}>
              <div>Admin Content</div>
            </ProtectedRoute>
          }
        />
      </Routes>
    </MemoryRouter>
  )
}

describe('ProtectedRoute', () => {
  beforeEach(() => {
    mockUser = null
    vi.stubGlobal('fetch', vi.fn().mockImplementation((url: string) => {
      if (url === '/api/auth/me') return Promise.resolve({ ok: false, status: 401 })
      if (url === '/api/auth/refresh') return Promise.resolve({ ok: false })
      if (url === '/api/auth/logout') return Promise.resolve({ ok: true })
      if (url === '/api/auth/setup') return Promise.resolve({ ok: true, json: () => Promise.resolve({ setupRequired: false }) })
      return Promise.reject(new Error(`unexpected fetch: ${url}`))
    }))
  })

  it('redirects unauthenticated users to /login', async () => {
    renderAt('/admin')
    await waitFor(() => { expect(screen.getByText('Login Page')).toBeInTheDocument() })
    expect(screen.queryByText('Admin Content')).not.toBeInTheDocument()
  })

  it('redirects authenticated users with insufficient role to / without ever rendering children', () => {
    mockUser = { id: 'u1', username: 'v', role: 'viewer' }
    renderAt('/admin', 'admin')
    expect(screen.getByText('Home Page')).toBeInTheDocument()
    expect(screen.queryByText('Admin Content')).not.toBeInTheDocument()
  })

  it('renders children for authenticated users with sufficient role', () => {
    mockUser = { id: 'u1', username: 'a', role: 'admin' }
    renderAt('/admin', 'admin')
    expect(screen.getByText('Admin Content')).toBeInTheDocument()
  })

  it('renders children regardless of role when minRole is not set (regression)', () => {
    mockUser = { id: 'u1', username: 'v', role: 'viewer' }
    renderAt('/admin')
    expect(screen.getByText('Admin Content')).toBeInTheDocument()
  })
})
