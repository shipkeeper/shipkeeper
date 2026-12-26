import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Routes, Route } from 'react-router-dom'
import '../i18n'

// externalTlsEnabledExplicit (backend/routes/auth.ts, POST /api/auth/login) drives a toast warning
// for Operator/Admin only, on a real login submission only - never on the silent access-token
// refresh, which this component never calls.
const setAuth = vi.fn()
vi.mock('../stores/auth', () => ({
  useAuthStore: (selector: (s: { setAuth: typeof setAuth }) => unknown) => selector({ setAuth }),
}))

const addToast = vi.fn()
vi.mock('../components/ui/Toast', () => ({
  useToastStore: (selector: (s: { addToast: typeof addToast }) => unknown) => selector({ addToast }),
}))

import { Login } from './Login'

function renderLogin() {
  return render(
    <MemoryRouter initialEntries={['/login']}>
      <Routes>
        <Route path="/login" element={<Login />} />
        <Route path="/" element={<div>Home Page</div>} />
      </Routes>
    </MemoryRouter>
  )
}

async function submitLogin() {
  await userEvent.type(screen.getByLabelText(/nom d'utilisateur|username/i), 'someone')
  await userEvent.type(screen.getByLabelText(/mot de passe|password/i), 'CorrectPassword1!')
  await userEvent.click(screen.getByRole('button', { name: /se connecter|sign in/i }))
}

function mockLoginResponse(body: { user: { id: string; username: string; role: string }; externalTlsEnabledExplicit: boolean }) {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
    ok: true,
    status: 200,
    json: () => Promise.resolve(body),
  }))
}

describe('Login - toast EXTERNAL_TLS_ENABLED (Operator/Admin, login réel uniquement)', () => {
  beforeEach(() => {
    setAuth.mockClear()
    addToast.mockClear()
  })

  it('login Admin, externalTlsEnabledExplicit=false → toast déclenché', async () => {
    mockLoginResponse({ user: { id: '1', username: 'admin', role: 'admin' }, externalTlsEnabledExplicit: false })
    renderLogin()

    await submitLogin()

    await waitFor(() => { expect(screen.getByText('Home Page')).toBeInTheDocument() })
    expect(addToast).toHaveBeenCalledTimes(1)
    expect(addToast).toHaveBeenCalledWith(expect.any(String), 'error', 0)
  })

  it('login Operator, externalTlsEnabledExplicit=false → toast déclenché', async () => {
    mockLoginResponse({ user: { id: '2', username: 'op', role: 'operator' }, externalTlsEnabledExplicit: false })
    renderLogin()

    await submitLogin()

    await waitFor(() => { expect(screen.getByText('Home Page')).toBeInTheDocument() })
    expect(addToast).toHaveBeenCalledTimes(1)
  })

  it('login Admin, externalTlsEnabledExplicit=true (EXTERNAL_TLS_ENABLED explicite) → pas de toast', async () => {
    mockLoginResponse({ user: { id: '1', username: 'admin', role: 'admin' }, externalTlsEnabledExplicit: true })
    renderLogin()

    await submitLogin()

    await waitFor(() => { expect(screen.getByText('Home Page')).toBeInTheDocument() })
    expect(addToast).not.toHaveBeenCalled()
  })

  it('login Viewer, externalTlsEnabledExplicit=false → pas de toast (rôle exclu)', async () => {
    mockLoginResponse({ user: { id: '3', username: 'viewer', role: 'viewer' }, externalTlsEnabledExplicit: false })
    renderLogin()

    await submitLogin()

    await waitFor(() => { expect(screen.getByText('Home Page')).toBeInTheDocument() })
    expect(addToast).not.toHaveBeenCalled()
  })
})

describe('Login - version jamais demandée avant la connexion', () => {
  it("affichage et soumission de la page de connexion → aucun appel à /api/about", async () => {
    mockLoginResponse({ user: { id: '1', username: 'admin', role: 'admin' }, externalTlsEnabledExplicit: true })
    renderLogin()
    await submitLogin()
    await waitFor(() => { expect(screen.getByText('Home Page')).toBeInTheDocument() })

    const urls = vi.mocked(fetch).mock.calls.map(([input]) => (input instanceof Request ? input.url : input.toString()))
    expect(urls.length).toBeGreaterThan(0)
    expect(urls.some(url => url.includes('/api/about'))).toBe(false)
  })
})
