import { useState, useEffect, type FormEvent } from 'react'
import { useNavigate } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { Anchor, CheckCircle2 } from 'lucide-react'
import { SETUP_TOKEN_PATTERN } from '../../../shared/setupTokenFormat'

type SetupStep = 'welcome' | 'create-admin' | 'confirmation'

// Message de chaque refus du serveur (POST /api/auth/setup) ; tout autre statut : message générique.
const SETUP_ERROR_KEYS: Partial<Record<number, string>> = {
  400: 'auth.setup.error.validation',
  401: 'auth.setup.error.tokenRejected',
  409: 'auth.setup.error.alreadyCompleted',
  429: 'auth.setup.error.rateLimited',
}

// Jeton du lien (?token=…), lu une seule fois au montage : ensuite, seul l'état du formulaire le porte.
function readTokenFromUrl(): string {
  return new URLSearchParams(window.location.search).get('token') ?? ''
}

// Retire le jeton de l'URL (historique, barre d'adresse, captures d'écran), sans navigation : les autres paramètres,
// le fragment et l'état de l'historique (React Router) sont gardés.
function removeTokenFromUrl(): void {
  const url = new URL(window.location.href)
  if (!url.searchParams.has('token')) return
  url.searchParams.delete('token')
  window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`)
}

function StepDots({ step }: { step: SetupStep }) {
  const steps: SetupStep[] = ['welcome', 'create-admin', 'confirmation']
  return (
    <div className="flex items-center gap-2 justify-center mb-6">
      {steps.map((s, i) => (
        <div
          key={s}
          className={`h-2 rounded-full transition-all duration-200 ${
            s === step ? 'w-6 bg-amber' : steps.indexOf(step) > i ? 'w-2 bg-badge-ok-fg' : 'w-2 bg-border-medium'
          }`}
        />
      ))}
    </div>
  )
}

export function Setup() {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const [ready, setReady] = useState(false)
  const [step, setStep] = useState<SetupStep>('welcome')
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [token, setToken] = useState(readTokenFromUrl)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)

  useEffect(() => { removeTokenFromUrl() }, [])

  useEffect(() => {
    let cancelled = false
    async function checkSetup() {
      try {
        const res = await fetch('/api/auth/setup', { credentials: 'include' })
        if (cancelled) return
        if (!res.ok) { void navigate('/login', { replace: true }); return }
        const data = (await res.json()) as { setupRequired: boolean }
        if (cancelled) return
        if (!data.setupRequired) { void navigate('/login', { replace: true }); return }
        setReady(true)
      } catch {
        if (!cancelled) void navigate('/login', { replace: true })
      }
    }
    void checkSetup()
    return () => { cancelled = true }
  }, [navigate])

  useEffect(() => {
    if (step !== 'confirmation') return
    const id = setTimeout(() => { void navigate('/login', { replace: true }) }, 2500)
    return () => { clearTimeout(id) }
  }, [step, navigate])

  async function handleSubmit(e: FormEvent) {
    e.preventDefault()
    setError(null)
    const setupToken = token.trim()
    if (setupToken === '') {
      setError(t('auth.setup.error.tokenMissing'))
      return
    }
    if (!SETUP_TOKEN_PATTERN.test(setupToken)) {
      setError(t('auth.setup.error.tokenFormat'))
      return
    }
    if (password !== confirm) {
      setError(t('auth.setup.error.passwordMismatch'))
      return
    }
    if (password.length < 8) {
      setError(t('auth.setup.error.passwordTooShort'))
      return
    }
    setLoading(true)
    try {
      const res = await fetch('/api/auth/setup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password, token: setupToken }),
        credentials: 'include',
      })
      if (!res.ok) {
        setError(t(SETUP_ERROR_KEYS[res.status] ?? 'auth.setup.error.generic'))
        return
      }
      setStep('confirmation')
    } catch {
      setError(t('auth.setup.error.generic'))
    } finally {
      setLoading(false)
    }
  }

  if (!ready) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-surface-deep">
        <p className="text-ship-secondary">{t('app.loading')}</p>
      </div>
    )
  }

  return (
    <div className="min-h-screen flex items-center justify-center bg-surface-deep">
      <div className="w-full max-w-sm p-8">
        {/* Logo */}
        <div className="flex flex-col items-center gap-2 mb-6">
          <Anchor size={32} className="text-amber" />
          <h1 className="text-2xl font-bold font-rajdhani text-amber uppercase tracking-wider">ShipKeeper</h1>
        </div>

        <StepDots step={step} />

        {step === 'welcome' && (
          <div className="flex flex-col items-center gap-4 text-center">
            <h2 className="font-rajdhani font-bold text-xl text-ship-primary uppercase tracking-wide">
              {t('auth.setup.welcome')}
            </h2>
            <p className="text-sm text-ship-secondary">{t('auth.setup.description')}</p>
            <button
              type="button"
              onClick={() => { setStep('create-admin') }}
              className="mt-2 w-full py-2.5 px-4 bg-amber hover:bg-amber-dark text-surface-deep font-rajdhani font-semibold uppercase tracking-wider rounded-lg transition-colors"
            >
              {t('auth.setup.begin')}
            </button>
          </div>
        )}

        {step === 'create-admin' && (
          <form onSubmit={(e) => { void handleSubmit(e) }} className="space-y-4">
            <h2 className="font-rajdhani font-bold text-lg text-ship-primary uppercase tracking-wide text-center mb-4">
              {t('auth.setup.createAdmin')}
            </h2>
            <div>
              <label className="block text-xs font-rajdhani font-semibold uppercase tracking-wide text-ship-secondary mb-1.5" htmlFor="setup-token">
                {t('auth.setup.token')}
              </label>
              <input
                id="setup-token"
                type="text"
                aria-required="true"
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                aria-describedby="setup-token-help"
                value={token}
                onChange={e => { setToken(e.target.value) }}
                className="w-full px-3 py-2 bg-surface-primary border border-border-subtle rounded-lg text-ship-primary font-mono text-xs focus:outline-hidden focus:ring-2 focus:ring-amber"
              />
              <p id="setup-token-help" className="mt-1 text-xs text-ship-tertiary">{t('auth.setup.tokenHelp')}</p>
            </div>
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
                className="w-full px-3 py-2 bg-surface-primary border border-border-subtle rounded-lg text-ship-primary focus:outline-hidden focus:ring-2 focus:ring-amber"
              />
            </div>
            <div>
              <label className="block text-xs font-rajdhani font-semibold uppercase tracking-wide text-ship-secondary mb-1.5" htmlFor="password">
                {t('auth.password')}
              </label>
              <input
                id="password"
                type="password"
                autoComplete="new-password"
                required
                value={password}
                onChange={e => { setPassword(e.target.value) }}
                className="w-full px-3 py-2 bg-surface-primary border border-border-subtle rounded-lg text-ship-primary focus:outline-hidden focus:ring-2 focus:ring-amber"
              />
            </div>
            <div>
              <label className="block text-xs font-rajdhani font-semibold uppercase tracking-wide text-ship-secondary mb-1.5" htmlFor="confirm">
                {t('auth.setup.passwordConfirm')}
              </label>
              <input
                id="confirm"
                type="password"
                autoComplete="new-password"
                required
                value={confirm}
                onChange={e => { setConfirm(e.target.value) }}
                className="w-full px-3 py-2 bg-surface-primary border border-border-subtle rounded-lg text-ship-primary focus:outline-hidden focus:ring-2 focus:ring-amber"
              />
            </div>
            {error !== null && (
              <div className="rounded-lg bg-badge-error border border-badge-error-fg/30 px-3 py-2">
                <p className="text-sm text-badge-error-fg font-rajdhani">{error}</p>
              </div>
            )}
            <button
              type="submit"
              disabled={loading}
              className="w-full py-2.5 px-4 bg-amber hover:bg-amber-dark disabled:opacity-50 text-surface-deep font-rajdhani font-semibold uppercase tracking-wider rounded-lg transition-colors"
            >
              {loading ? t('app.loading') : t('auth.setup.createAdmin')}
            </button>
          </form>
        )}

        {step === 'confirmation' && (
          <div className="flex flex-col items-center gap-4 text-center">
            <CheckCircle2 size={40} className="text-badge-ok-fg" />
            <h2 className="font-rajdhani font-bold text-xl text-ship-primary uppercase tracking-wide">
              {t('auth.setup.success')}
            </h2>
            <p className="text-sm text-ship-secondary">{t('auth.setup.redirecting')}</p>
          </div>
        )}
      </div>
    </div>
  )
}
