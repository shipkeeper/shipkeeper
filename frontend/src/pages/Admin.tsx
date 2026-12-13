import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useUsers, useSessions, useCreateUser, useDeleteUser, useUpdateUser, useRevokeSession } from '../hooks/useUsers'
import { useAuthStore } from '../stores/auth'
import { ConfirmActionModal } from '../components/ui/ConfirmActionModal'
import type { Role, User } from '../../../shared/types'

const ROLES: Role[] = ['admin', 'operator', 'viewer']

function RoleBadge({ role }: { role: Role }) {
  const cls =
    role === 'admin'    ? 'bg-badge-error/40 text-badge-error-fg' :
    role === 'operator' ? 'bg-marine/50 text-sky' :
    'bg-surface-card text-ship-secondary'
  return <span className={`rounded-sm px-1.5 py-0.5 text-xs font-medium ${cls}`}>{role}</span>
}

function CreateUserModal({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation()
  const { mutate: create, isPending, error } = useCreateUser()
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [role, setRole] = useState<Role>('viewer')

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault()
    create({ username, password, role }, { onSuccess: onClose })
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-surface-deep/80">
      <div className="w-full max-w-sm rounded-lg border border-border-subtle bg-surface-primary p-6 shadow-xl">
        <h2 className="mb-4 text-lg font-semibold text-ship-primary">{t('admin.createUser')}</h2>
        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label className="mb-1 block text-sm text-ship-secondary">{t('auth.username')}</label>
            <input
              type="text"
              value={username}
              onChange={e => setUsername(e.target.value)}
              required
              className="w-full rounded border border-border-subtle bg-surface-card px-3 py-2 text-sm
                text-ship-primary focus:border-amber focus:outline-hidden"
            />
          </div>
          <div>
            <label className="mb-1 block text-sm text-ship-secondary">{t('auth.password')}</label>
            <input
              type="password"
              value={password}
              onChange={e => setPassword(e.target.value)}
              minLength={8}
              required
              className="w-full rounded border border-border-subtle bg-surface-card px-3 py-2 text-sm
                text-ship-primary focus:border-amber focus:outline-hidden"
            />
          </div>
          <div>
            <label className="mb-1 block text-sm text-ship-secondary">{t('admin.role')}</label>
            <select
              value={role}
              onChange={e => setRole(e.target.value as Role)}
              className="w-full rounded border border-border-subtle bg-surface-card px-3 py-2 text-sm
                text-ship-primary focus:border-amber focus:outline-hidden"
            >
              {ROLES.map(r => <option key={r} value={r}>{r}</option>)}
            </select>
          </div>
          {error && (
            <p className="text-sm text-badge-error-fg">
              {error.message === 'USERNAME_EXISTS' ? t('admin.error.usernameExists') : t('errors.generic')}
            </p>
          )}
          <div className="flex justify-end gap-3 pt-2">
            <button type="button" onClick={onClose}
              className="rounded-sm px-4 py-2 text-sm text-ship-secondary hover:text-ship-primary transition-colors">
              {t('actions.cancel')}
            </button>
            <button type="submit" disabled={isPending}
              className="rounded bg-amber px-4 py-2 text-sm font-semibold text-surface-deep
                hover:bg-amber-dark disabled:opacity-50 transition-colors">
              {isPending ? t('admin.creating') : t('actions.confirm')}
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}

interface PendingRoleChange {
  userId: string
  role: Role
}

function UserRow({ user, currentUserId, onRequestRoleChange, onRequestPasswordReset }: {
  user: User
  currentUserId: string
  onRequestRoleChange: (change: PendingRoleChange) => void
  onRequestPasswordReset: (userId: string) => void
}) {
  const { t } = useTranslation()
  const { mutate: deleteUser, isPending: deleting } = useDeleteUser()
  const isSelf = user.id === currentUserId

  return (
    <tr className="border-b border-[#B8D0E4] dark:border-border-subtle hover:bg-[#C8DFF0] dark:hover:bg-surface-primary/50 transition-colors">
      <td className="px-4 py-3 text-sm text-surface-primary dark:text-ship-primary">{user.username}</td>
      <td className="px-4 py-3"><RoleBadge role={user.role} /></td>
      <td className="px-4 py-3 text-xs text-[#2F5470] dark:text-ship-tertiary">
        {new Date(user.createdAt).toLocaleDateString()}
      </td>
      <td className="px-4 py-3">
        <div className="flex items-center gap-2">
          {!isSelf && (
            <select
              value={user.role}
              onChange={e => onRequestRoleChange({ userId: user.id, role: e.target.value as Role })}
              className="rounded border border-[#B8D0E4] dark:border-border-subtle bg-[#D8E8F4] dark:bg-surface-primary px-2 py-1 text-xs
                text-[#2F5470] dark:text-ship-secondary focus:border-amber focus:outline-hidden"
            >
              {ROLES.map(r => <option key={r} value={r}>{r}</option>)}
            </select>
          )}
          {/* Absente sur sa propre ligne - cohérent avec le blocage backend (PUT
              /api/admin/users/:id rejette un password sur son propre id, cf. admin.ts).
              Un admin change son propre mot de passe via POST /api/auth/password (page /account). */}
          {!isSelf && (
            <button
              onClick={() => onRequestPasswordReset(user.id)}
              className="rounded px-2 py-1 text-xs text-ship-secondary hover:text-ship-primary hover:bg-surface-card
                transition-colors"
            >
              {t('admin.resetPassword.action')}
            </button>
          )}
          {!isSelf && (
            <button
              onClick={() => deleteUser(user.id)}
              disabled={deleting}
              className="rounded px-2 py-1 text-xs text-badge-error-fg hover:bg-badge-error/30
                disabled:opacity-50 transition-colors"
            >
              {t('admin.delete')}
            </button>
          )}
          {isSelf && <span className="text-xs text-[#2F5470] dark:text-ship-tertiary">{t('admin.you')}</span>}
        </div>
      </td>
    </tr>
  )
}

function ResetPasswordModal({ userId, onClose }: { userId: string; onClose: () => void }) {
  const { t } = useTranslation()
  const { mutate: updateUser, isPending, error } = useUpdateUser()
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [mismatch, setMismatch] = useState(false)

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault()
    if (password !== confirm) {
      setMismatch(true)
      return
    }
    setMismatch(false)
    updateUser({ id: userId, password }, { onSuccess: onClose })
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-surface-deep/80">
      <div className="w-full max-w-sm rounded-lg border border-border-subtle bg-surface-primary p-6 shadow-xl">
        <h2 className="mb-2 text-lg font-semibold text-ship-primary">{t('admin.resetPassword.title')}</h2>
        {/* Même révocation de session que le changement de rôle (finding #2, audit sécurité
            2026-07-27 - revokesSessions = Boolean(updates.password || updates.role) dans
            admin.ts) : avertissement inline plutôt qu'une modale de confirmation séparée comme
            pour le rôle - ce formulaire contient déjà une saisie active (le nouveau mot de
            passe), l'utilisateur ne clique pas "confirmer" à l'aveugle. */}
        <p className="mb-4 text-sm text-ship-secondary">{t('admin.resetPassword.body')}</p>
        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label className="mb-1 block text-sm text-ship-secondary" htmlFor="resetPassword">{t('auth.password')}</label>
            <input
              id="resetPassword"
              type="password"
              value={password}
              onChange={e => setPassword(e.target.value)}
              minLength={8}
              required
              className="w-full rounded border border-border-subtle bg-surface-card px-3 py-2 text-sm
                text-ship-primary focus:border-amber focus:outline-hidden"
            />
          </div>
          <div>
            <label className="mb-1 block text-sm text-ship-secondary" htmlFor="resetPasswordConfirm">{t('auth.setup.passwordConfirm')}</label>
            <input
              id="resetPasswordConfirm"
              type="password"
              value={confirm}
              onChange={e => setConfirm(e.target.value)}
              minLength={8}
              required
              className="w-full rounded border border-border-subtle bg-surface-card px-3 py-2 text-sm
                text-ship-primary focus:border-amber focus:outline-hidden"
            />
          </div>
          {mismatch && <p className="text-sm text-badge-error-fg">{t('auth.setup.error.passwordMismatch')}</p>}
          {error && <p className="text-sm text-badge-error-fg">{t('errors.generic')}</p>}
          <div className="flex justify-end gap-3 pt-2">
            <button type="button" onClick={onClose}
              className="rounded-sm px-4 py-2 text-sm text-ship-secondary hover:text-ship-primary transition-colors">
              {t('actions.cancel')}
            </button>
            <button type="submit" disabled={isPending}
              className="rounded bg-amber px-4 py-2 text-sm font-semibold text-surface-deep
                hover:bg-amber-dark disabled:opacity-50 transition-colors">
              {t('actions.confirm')}
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}

export function Admin() {
  const { t } = useTranslation()
  const { data: users, isLoading: usersLoading } = useUsers()
  const { data: sessions, isLoading: sessionsLoading } = useSessions()
  const { mutate: revokeSession } = useRevokeSession()
  const { mutate: updateUser, isPending: updatingUser } = useUpdateUser()
  const [showCreate, setShowCreate] = useState(false)
  const [pendingRoleChange, setPendingRoleChange] = useState<PendingRoleChange | null>(null)
  const [pendingPasswordReset, setPendingPasswordReset] = useState<string | null>(null)
  const currentUser = useAuthStore(s => s.user)

  return (
    <div className="px-6 py-6 space-y-10">
      <section>
        <div className="mb-4 flex items-center justify-between">
          <h2 className="text-sm font-semibold uppercase tracking-wider text-[#2F5470] dark:text-ship-secondary">
            {t('admin.users')}
          </h2>
          <button
            onClick={() => setShowCreate(true)}
            className="rounded bg-amber px-3 py-1.5 text-sm font-semibold text-surface-deep
              hover:bg-amber-dark transition-colors"
          >
            {t('admin.createUser')}
          </button>
        </div>

        {usersLoading
          ? <p className="text-sm text-[#2F5470] dark:text-ship-secondary">{t('app.loading')}</p>
          : (
            <div className="overflow-auto rounded-sm border border-[#B8D0E4] dark:border-border-subtle bg-[#D8E8F4] dark:bg-surface-card">
              <table className="w-full text-left">
                <thead className="border-b border-[#B8D0E4] dark:border-border-subtle text-xs uppercase text-[#2F5470] dark:text-ship-tertiary">
                  <tr>
                    <th className="px-4 py-3">{t('auth.username')}</th>
                    <th className="px-4 py-3">{t('admin.role')}</th>
                    <th className="px-4 py-3">{t('admin.createdAt')}</th>
                    <th className="px-4 py-3">{t('admin.actions')}</th>
                  </tr>
                </thead>
                <tbody>
                  {users?.map(u => (
                    <UserRow
                      key={u.id}
                      user={u}
                      currentUserId={currentUser?.id ?? ''}
                      onRequestRoleChange={setPendingRoleChange}
                      onRequestPasswordReset={setPendingPasswordReset}
                    />
                  ))}
                </tbody>
              </table>
            </div>
          )
        }
      </section>

      <section>
        <h2 className="mb-4 text-sm font-semibold uppercase tracking-wider text-[#2F5470] dark:text-ship-secondary">
          {t('admin.sessions')}
        </h2>

        {sessionsLoading
          ? <p className="text-sm text-[#2F5470] dark:text-ship-secondary">{t('app.loading')}</p>
          : (
            <div className="overflow-auto rounded-sm border border-[#B8D0E4] dark:border-border-subtle bg-[#D8E8F4] dark:bg-surface-card">
              <table className="w-full text-left">
                <thead className="border-b border-[#B8D0E4] dark:border-border-subtle text-xs uppercase text-[#2F5470] dark:text-ship-tertiary">
                  <tr>
                    <th className="px-4 py-3">{t('auth.username')}</th>
                    <th className="px-4 py-3">{t('admin.sessionCreated')}</th>
                    <th className="px-4 py-3">{t('admin.sessionExpires')}</th>
                    <th className="px-4 py-3"></th>
                  </tr>
                </thead>
                <tbody>
                  {sessions?.map(s => (
                    <tr key={s.id} className="border-b border-[#B8D0E4] dark:border-border-subtle hover:bg-[#C8DFF0] dark:hover:bg-surface-primary/50 transition-colors">
                      <td className="px-4 py-3 text-sm text-surface-primary dark:text-ship-primary">{s.username}</td>
                      <td className="px-4 py-3 text-xs text-[#2F5470] dark:text-ship-tertiary">
                        {new Date(s.createdAt).toLocaleString()}
                      </td>
                      <td className="px-4 py-3 text-xs text-[#2F5470] dark:text-ship-tertiary">
                        {new Date(s.expiresAt).toLocaleString()}
                      </td>
                      <td className="px-4 py-3">
                        <button
                          onClick={() => revokeSession(s.id)}
                          className="rounded-sm px-2 py-1 text-xs text-badge-error-fg hover:bg-badge-error/30 transition-colors"
                        >
                          {t('admin.revoke')}
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {sessions?.length === 0 && (
                <p className="px-4 py-6 text-center text-sm text-[#2F5470] dark:text-ship-tertiary">{t('admin.noSessions')}</p>
              )}
            </div>
          )
        }
      </section>

      {showCreate && <CreateUserModal onClose={() => setShowCreate(false)} />}
      {/* Modal de confirmation bloquante (finding #2, audit sécurité 2026-07-27) : l'utilisateur
          ciblé perd sa session en cours - pas un simple changement de préférence. Le texte
          précise "sous 15 minutes maximum" plutôt que "immédiatement" : l'access_token JWT déjà
          émis reste valide jusqu'à son expiration naturelle (15 min max), seul le renouvellement
          (refresh_token) et l'accès à la prochaine requête après expiration du cache de
          vérification sont coupés. */}
      {pendingRoleChange && (
        <ConfirmActionModal
          title={t('admin.confirmCredentialsChange.title')}
          body={t('admin.confirmCredentialsChange.body')}
          pending={updatingUser}
          onCancel={() => setPendingRoleChange(null)}
          onConfirm={() =>
            updateUser(
              { id: pendingRoleChange.userId, role: pendingRoleChange.role },
              { onSuccess: () => setPendingRoleChange(null), onError: () => setPendingRoleChange(null) }
            )
          }
        />
      )}
      {pendingPasswordReset && (
        // key={userId} force un remount propre si la cible change sans repasser par null -
        // pas le flux normal aujourd'hui, mais rien ne l'empêche structurellement ; évite que
        // le state interne (password/confirm/mismatch) d'une cible précédente ne fuite sur la
        // suivante.
        <ResetPasswordModal key={pendingPasswordReset} userId={pendingPasswordReset} onClose={() => setPendingPasswordReset(null)} />
      )}
    </div>
  )
}
