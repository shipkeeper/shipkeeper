import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Routes, Route } from 'react-router-dom'
import '../i18n'

// Régression : crypto.randomUUID() est absent hors contexte sécurisé (HTTP simple), ce qui
// faisait planter useToastStore.addToast (Toast.tsx) et donc tout le flux de login pour les
// rôles Operator/Admin sans EXTERNAL_TLS_ENABLED explicite. Le store Toast réel est utilisé ici
// (non mocké), contrairement à Login.test.tsx, pour vérifier que safeRandomUUID() absorbe bien
// l'absence de crypto.randomUUID.
const setAuth = vi.fn()
vi.mock('../stores/auth', () => ({
  useAuthStore: (selector: (s: { setAuth: typeof setAuth }) => unknown) => selector({ setAuth }),
}))

import { Login } from './Login'
import { ToastContainer } from '../components/ui/Toast'

function renderLogin() {
  return render(
    <MemoryRouter initialEntries={['/login']}>
      <Routes>
        <Route path="/login" element={<><Login /><ToastContainer /></>} />
        <Route path="/" element={<div>Home Page</div>} />
      </Routes>
    </MemoryRouter>
  )
}

describe('Login - repli sur safeRandomUUID quand crypto.randomUUID est indisponible', () => {
  beforeEach(() => {
    setAuth.mockClear()
    vi.stubGlobal('crypto', {
      randomUUID: undefined,
      getRandomValues: crypto.getRandomValues.bind(crypto),
    })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({
        user: { id: '2', username: 'op', role: 'operator' },
        externalTlsEnabledExplicit: false,
      }),
    }))
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('affiche le toast sans exception et navigue vers / malgré crypto.randomUUID absent', async () => {
    renderLogin()

    await userEvent.type(screen.getByLabelText(/nom d'utilisateur|username/i), 'op')
    await userEvent.type(screen.getByLabelText(/mot de passe|password/i), 'CorrectPassword1!')
    await userEvent.click(screen.getByRole('button', { name: /se connecter|sign in/i }))

    await waitFor(() => { expect(screen.getByText('Home Page')).toBeInTheDocument() })
    expect(setAuth).toHaveBeenCalledTimes(1)
  })
})
