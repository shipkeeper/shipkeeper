import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import '../i18n'
import { Account } from './Account'

vi.mock('../lib/api', () => ({
  apiFetch: vi.fn(),
}))

import { apiFetch } from '../lib/api'

function renderAccount() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  return render(
    <QueryClientProvider client={queryClient}>
      <Account />
    </QueryClientProvider>
  )
}

function fillForm(current: string, next: string, confirm: string) {
  fireEvent.change(screen.getByLabelText(/mot de passe actuel/i), { target: { value: current } })
  fireEvent.change(screen.getByLabelText(/nouveau mot de passe/i), { target: { value: next } })
  fireEvent.change(screen.getByLabelText(/confirmer le mot de passe/i), { target: { value: confirm } })
}

describe('Account - changement de mot de passe self-service', () => {
  const assignMock = vi.fn()

  beforeEach(() => {
    vi.mocked(apiFetch).mockReset()
    assignMock.mockClear()
    Object.defineProperty(window, 'location', {
      value: { assign: assignMock },
      writable: true,
      configurable: true,
    })
  })

  it('soumission déclenche la modale AVANT toute requête réseau', () => {
    renderAccount()
    fillForm('OldPassword1!', 'NewPassword1!', 'NewPassword1!')
    fireEvent.click(screen.getByRole('button', { name: /changer le mot de passe/i }))

    expect(screen.getByText(/confirmer le changement de mot de passe/i)).toBeInTheDocument()
    expect(apiFetch).not.toHaveBeenCalled()
  })

  it('confirmation → requête envoyée, succès → window.location.assign appelé avec /login', async () => {
    vi.mocked(apiFetch).mockResolvedValue(new Response(JSON.stringify({ success: true }), { status: 200 }))
    renderAccount()
    fillForm('OldPassword1!', 'NewPassword1!', 'NewPassword1!')
    fireEvent.click(screen.getByRole('button', { name: /changer le mot de passe/i }))

    fireEvent.click(screen.getByRole('button', { name: /^confirmer$/i }))

    await waitFor(() => { expect(apiFetch).toHaveBeenCalledTimes(1) })
    const [url, init] = vi.mocked(apiFetch).mock.calls[0]
    expect(url).toBe('/api/auth/password')
    expect(JSON.parse(init!.body as string)).toEqual({ currentPassword: 'OldPassword1!', newPassword: 'NewPassword1!' })

    await waitFor(() => { expect(assignMock).toHaveBeenCalledWith('/login') })
  })

  it('mismatch confirmation/nouveau mot de passe → aucune requête envoyée, pas de modale', () => {
    renderAccount()
    fillForm('OldPassword1!', 'NewPassword1!', 'Different1!')
    fireEvent.click(screen.getByRole('button', { name: /changer le mot de passe/i }))

    expect(screen.queryByText(/confirmer le changement de mot de passe/i)).not.toBeInTheDocument()
    expect(screen.getByText(/mots de passe ne correspondent pas/i)).toBeInTheDocument()
    expect(apiFetch).not.toHaveBeenCalled()
  })

  it('échec (mauvais ancien mot de passe) → message générique inline, pas de redirection', async () => {
    vi.mocked(apiFetch).mockResolvedValue(new Response(null, { status: 401 }))
    renderAccount()
    fillForm('WrongPassword!', 'NewPassword1!', 'NewPassword1!')
    fireEvent.click(screen.getByRole('button', { name: /changer le mot de passe/i }))
    fireEvent.click(screen.getByRole('button', { name: /^confirmer$/i }))

    await waitFor(() => { expect(screen.getByText(/mot de passe actuel incorrect/i)).toBeInTheDocument() })
    expect(assignMock).not.toHaveBeenCalled()
  })
})
