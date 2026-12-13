import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, within, fireEvent, waitFor } from '@testing-library/react'
import '../i18n'
import { Admin } from './Admin'

const users = [
  { id: 'admin-1', username: 'admin', role: 'admin' as const, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() },
  { id: 'viewer-1', username: 'viewer', role: 'viewer' as const, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() },
]

const updateUserMock = vi.fn((_vars: unknown, opts?: { onSuccess?: () => void }) => opts?.onSuccess?.())

vi.mock('../stores/auth', () => ({
  useAuthStore: (selector: (s: { user: { id: string; role: string } | null }) => unknown) =>
    selector({ user: { id: 'admin-1', role: 'admin' } }),
}))

vi.mock('../hooks/useUsers', () => ({
  useUsers: () => ({ data: users, isLoading: false }),
  useSessions: () => ({ data: [], isLoading: false }),
  useCreateUser: () => ({ mutate: vi.fn(), isPending: false, error: null }),
  useDeleteUser: () => ({ mutate: vi.fn(), isPending: false }),
  useUpdateUser: () => ({ mutate: updateUserMock, isPending: false, error: null }),
  useRevokeSession: () => ({ mutate: vi.fn() }),
}))

describe('Admin - action reset password gating par ligne', () => {
  it('absente sur la ligne de l\'admin courant, présente sur les autres lignes', () => {
    render(<Admin />)

    const rows = screen.getAllByRole('row')
    const adminRow = rows.find(r => within(r).queryAllByText('admin').length > 0)!
    const viewerRow = rows.find(r => within(r).queryAllByText('viewer').length > 0)!

    expect(within(adminRow).queryByRole('button', { name: /réinitialiser le mot de passe/i })).not.toBeInTheDocument()
    expect(within(viewerRow).getByRole('button', { name: /réinitialiser le mot de passe/i })).toBeInTheDocument()
  })
})

describe('Admin - ResetPasswordModal', () => {
  beforeEach(() => {
    updateUserMock.mockClear()
  })

  function openModalForViewer() {
    render(<Admin />)
    const rows = screen.getAllByRole('row')
    const viewerRow = rows.find(r => within(r).queryAllByText('viewer').length > 0)!
    fireEvent.click(within(viewerRow).getByRole('button', { name: /réinitialiser le mot de passe/i }))
  }

  it('avertit que la cible sera déconnectée de toutes ses sessions', () => {
    openModalForViewer()
    expect(screen.getByText(/déconnecté de toutes ses sessions actives/i)).toBeInTheDocument()
  })

  it('mots de passe identiques → updateUser appelé avec { id, password }', async () => {
    openModalForViewer()
    fireEvent.change(screen.getByLabelText(/^mot de passe$/i), { target: { value: 'NewPassword1!' } })
    fireEvent.change(screen.getByLabelText(/confirmer le mot de passe/i), { target: { value: 'NewPassword1!' } })
    fireEvent.click(screen.getByRole('button', { name: /^confirmer$/i }))

    await waitFor(() => { expect(updateUserMock).toHaveBeenCalledTimes(1) })
    expect(updateUserMock.mock.calls[0][0]).toEqual({ id: 'viewer-1', password: 'NewPassword1!' })
  })

  it('mismatch → bloque la soumission, affiche l\'erreur, updateUser jamais appelé', () => {
    openModalForViewer()
    fireEvent.change(screen.getByLabelText(/^mot de passe$/i), { target: { value: 'NewPassword1!' } })
    fireEvent.change(screen.getByLabelText(/confirmer le mot de passe/i), { target: { value: 'Different1!' } })
    fireEvent.click(screen.getByRole('button', { name: /^confirmer$/i }))

    expect(screen.getByText(/mots de passe ne correspondent pas/i)).toBeInTheDocument()
    expect(updateUserMock).not.toHaveBeenCalled()
  })
})
