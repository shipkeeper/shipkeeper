import { useState, type FormEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { useChangePassword } from '../hooks/useChangePassword'
import { ConfirmActionModal } from '../components/ui/ConfirmActionModal'
import { VersionLabel } from '../components/layout/VersionLabel'
import { useAbout } from '../hooks/useAbout'

export function Account() {
  const { t } = useTranslation()
  const { mutate: changePassword, isPending, error, reset } = useChangePassword()
  const [currentPassword, setCurrentPassword] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [mismatch, setMismatch] = useState(false)
  const [showConfirm, setShowConfirm] = useState(false)
  const { data: about } = useAbout()

  const clearPasswordFields = () => {
    setCurrentPassword('')
    setNewPassword('')
    setConfirmPassword('')
  }

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault()
    reset()
    // Validation frontend uniquement : un mismatch ne déclenche jamais de requête réseau, pas
    // même pour re-vérifier - la modale de confirmation (et donc l'appel à changePassword)
    // n'est atteignable qu'une fois les deux champs identiques.
    if (newPassword !== confirmPassword) {
      setMismatch(true)
      return
    }
    setMismatch(false)
    setShowConfirm(true)
  }

  const handleConfirm = () => {
    changePassword(
      { currentPassword, newPassword },
      {
        onSuccess: () => {
          // Hard navigation, pas navigate() de react-router - même raison structurelle que le
          // fix RBAC du logout (Sidebar.tsx) : <BrowserRouter> enveloppe sa propre mise à jour
          // de route dans React.startTransition(), indépendamment de toute option passée à
          // navigate(), et flushSync ne peut pas forcer cette mise à jour à résoudre de façon
          // synchrone. Voir les notes internes, session 2026-07-29.
          window.location.assign('/login')
        },
        onError: () => {
          setShowConfirm(false)
          clearPasswordFields()
        },
      }
    )
  }

  return (
    <div className="mx-auto max-w-md px-6 py-8 space-y-6">
      <h1 className="text-sm font-semibold uppercase tracking-wider text-[#2F5470] dark:text-ship-secondary">
        {t('account.title')}
      </h1>

      <form onSubmit={handleSubmit} className="space-y-4">
        <div>
          <label className="mb-1 block text-sm text-ship-secondary" htmlFor="currentPassword">
            {t('account.currentPassword')}
          </label>
          <input
            id="currentPassword"
            type="password"
            value={currentPassword}
            onChange={e => setCurrentPassword(e.target.value)}
            required
            className="w-full rounded border border-border-subtle bg-surface-card px-3 py-2 text-sm
              text-ship-primary focus:border-amber focus:outline-hidden"
          />
        </div>
        <div>
          <label className="mb-1 block text-sm text-ship-secondary" htmlFor="newPassword">
            {t('account.newPassword')}
          </label>
          <input
            id="newPassword"
            type="password"
            value={newPassword}
            onChange={e => setNewPassword(e.target.value)}
            minLength={8}
            required
            className="w-full rounded border border-border-subtle bg-surface-card px-3 py-2 text-sm
              text-ship-primary focus:border-amber focus:outline-hidden"
          />
        </div>
        <div>
          <label className="mb-1 block text-sm text-ship-secondary" htmlFor="confirmPassword">
            {t('auth.setup.passwordConfirm')}
          </label>
          <input
            id="confirmPassword"
            type="password"
            value={confirmPassword}
            onChange={e => setConfirmPassword(e.target.value)}
            minLength={8}
            required
            className="w-full rounded border border-border-subtle bg-surface-card px-3 py-2 text-sm
              text-ship-primary focus:border-amber focus:outline-hidden"
          />
        </div>

        {mismatch && <p className="text-sm text-badge-error-fg">{t('auth.setup.error.passwordMismatch')}</p>}
        {error && (
          <p className="text-sm text-badge-error-fg">
            {error.message === 'INVALID_CURRENT_PASSWORD' ? t('account.error.invalidCurrentPassword') : t('errors.generic')}
          </p>
        )}

        <div className="pt-2">
          <button
            type="submit"
            className="rounded bg-amber px-4 py-2 text-sm font-semibold text-surface-deep
              hover:bg-amber-dark transition-colors"
          >
            {t('account.submit')}
          </button>
        </div>
      </form>

      {/* Version : ici pour tous les rôles (Administration est réservée aux admins), et lisible sidebar repliée. */}
      {about && (
        <section className="border-t border-border-subtle pt-6">
          <h2 className="mb-2 text-sm font-semibold uppercase tracking-wider text-[#2F5470] dark:text-ship-secondary">
            {t('about.title')}
          </h2>
          <dl className="flex gap-2 text-sm">
            <dt className="text-ship-secondary">{t('about.version')}</dt>
            <dd className="text-ship-primary"><VersionLabel version={about.version} className="text-amber" /></dd>
          </dl>
        </section>
      )}

      {showConfirm && (
        <ConfirmActionModal
          title={t('account.confirmChange.title')}
          body={t('account.confirmChange.body')}
          pending={isPending}
          onCancel={() => setShowConfirm(false)}
          onConfirm={handleConfirm}
        />
      )}
    </div>
  )
}
