import { useState, type FormEvent } from 'react'
import { useNavigate } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { Anchor } from 'lucide-react'
import { useAuthStore } from '../stores/auth'
import { useToastStore } from '../components/ui/Toast'
import { hasMinRole } from '../lib/roles'
import type { User } from '../../../shared/types'

export function Login() {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const setAuth = useAuthStore(s => s.setAuth)
  const addToast = useToastStore(s => s.addToast)
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)

  async function handleSubmit(e: FormEvent) {
    e.preventDefault()
    setError(null)
    setLoading(true)
    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password }),
        credentials: 'include',
      })
      if (res.status === 401) {
        setError(t('auth.error.invalid'))
        return
      }
      if (!res.ok) {
        setError(t('auth.error.generic'))
        return
      }
      const data = (await res.json()) as { user: User; externalTlsEnabledExplicit: boolean }
      setAuth(data.user)
      // externalTlsEnabledExplicit only ever comes from POST /api/auth/login - the silent
      // access-token refresh (ProtectedRoute.tsx, lib/api.ts) never carries this field, so this
      // toast cannot fire outside of a real credentials submission.
      if (!data.externalTlsEnabledExplicit && hasMinRole(data.user.role, 'operator')) {
        addToast(t('auth.externalTlsWarning'), 'error', 0)
      }
      await navigate('/', { replace: true })
    } catch {
      setError(t('auth.error.generic'))
    } finally {
      setLoading(false)
    }
  }

  return (
    <div className="min-h-screen flex items-center justify-center bg-surface-deep">
      <div className="w-full max-w-sm p-8">
        {/* Logo */}
        <div className="flex flex-col items-center gap-2 mb-8">
          <Anchor size={36} className="text-amber" />
          <h1 className="text-2xl font-bold font-rajdhani text-amber uppercase tracking-wider">
            ShipKeeper
          </h1>
        </div>

        <form onSubmit={(e) => { void handleSubmit(e) }} className="space-y-4">
          <div>
            <label className="block text-xs font-rajdhani font-semibold uppercase tracking-wide text-ship-secondary mb-1.5" htmlFor="username">
              {t('auth.username')}
            </label>
            <input
              id="username"
              type="text"
              autoComplete="username"
              required
              value={username}
              onChange={e => { setUsername(e.target.value) }}
              className="w-full px-3 py-2 bg-surface-primary border border-border-subtle rounded-lg text-ship-primary placeholder-ship-tertiary focus:outline-hidden focus:ring-2 focus:ring-amber transition-colors"
            />
          </div>
          <div>
            <label className="block text-xs font-rajdhani font-semibold uppercase tracking-wide text-ship-secondary mb-1.5" htmlFor="password">
              {t('auth.password')}
            </label>
            <input
              id="password"
              type="password"
              autoComplete="current-password"
              required
              value={password}
              onChange={e => { setPassword(e.target.value) }}
              className="w-full px-3 py-2 bg-surface-primary border border-border-subtle rounded-lg text-ship-primary placeholder-ship-tertiary focus:outline-hidden focus:ring-2 focus:ring-amber transition-colors"
            />
          </div>

          {error !== null && (
            <div className="flex items-center gap-2 rounded-lg bg-badge-error border border-badge-error-fg/30 px-3 py-2">
              <p className="text-sm text-badge-error-fg font-rajdhani">{error}</p>
            </div>
          )}

          <button
            type="submit"
            disabled={loading}
            className="w-full py-2.5 px-4 bg-amber hover:bg-amber-dark disabled:opacity-50 text-surface-deep font-rajdhani font-semibold uppercase tracking-wider rounded-lg transition-colors active:scale-[0.98] focus:outline-hidden focus:ring-2 focus:ring-amber focus:ring-offset-2 focus:ring-offset-surface-card"
          >
            {loading ? t('app.loading') : t('auth.submit')}
          </button>
        </form>
      </div>
    </div>
  )
}
