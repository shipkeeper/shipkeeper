import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Navigate, useLocation } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { useAuthStore } from '../stores/auth'
import { hasMinRole } from '../lib/roles'
import type { Role, User } from '../../../shared/types'

interface Props {
  children: ReactNode
  minRole?: Role
}

type CheckState = 'loading' | 'authenticated' | 'setup_required' | 'unauthenticated'

export function ProtectedRoute({ children, minRole }: Props) {
  const { t } = useTranslation()
  const location = useLocation()
  const user = useAuthStore(s => s.user)
  const setAuth = useAuthStore(s => s.setAuth)
  const clearAuth = useAuthStore(s => s.clearAuth)

  // Capture whether user was already in store at mount (post-login vs. page refresh)
  const storeHadUserAtMount = useRef(user !== null)

  const [state, setState] = useState<CheckState>(() =>
    user !== null ? 'authenticated' : 'loading'
  )

  useEffect(() => {
    // Post-login: store already has user - trust it, no redirect on API failure
    if (storeHadUserAtMount.current) return

    // Page refresh: store is empty - verify cookie with server
    let cancelled = false
    async function check() {
      try {
        const meRes = await fetch('/api/auth/me', { credentials: 'include' })
        if (cancelled) return
        if (meRes.ok) {
          const data = (await meRes.json()) as { user: User }
          setAuth(data.user)
          setState('authenticated')
          return
        }

        if (meRes.status === 401) {
          const refreshRes = await fetch('/api/auth/refresh', {
            method: 'POST',
            credentials: 'include',
          })
          if (!cancelled && refreshRes.ok) {
            const retryRes = await fetch('/api/auth/me', { credentials: 'include' })
            if (!cancelled && retryRes.ok) {
              const data = (await retryRes.json()) as { user: User }
              setAuth(data.user)
              setState('authenticated')
              return
            }
          }
          await fetch('/api/auth/logout', { method: 'POST', credentials: 'include' }).catch(() => {})
        }

        if (cancelled) return
        clearAuth()
        const setupRes = await fetch('/api/auth/setup', { credentials: 'include' })
        if (cancelled) return
        if (setupRes.ok) {
          const data = (await setupRes.json()) as { setupRequired: boolean }
          setState(data.setupRequired ? 'setup_required' : 'unauthenticated')
        } else {
          setState('unauthenticated')
        }
      } catch {
        if (!cancelled) setState('unauthenticated')
      }
    }
    void check()
    return () => { cancelled = true }
  }, [setAuth, clearAuth])

  if (state === 'loading') {
    return (
      <div className="min-h-screen flex items-center justify-center bg-gray-950">
        <p className="text-gray-400">{t('app.loading')}</p>
      </div>
    )
  }
  // Query string gardée : le lien du jeton d'installation peut viser une autre page que /setup (/?token=…).
  if (state === 'setup_required') return <Navigate to={{ pathname: '/setup', search: location.search }} replace />
  if (state === 'unauthenticated') return <Navigate to="/login" replace />
  if (minRole && !hasMinRole(user?.role, minRole)) return <Navigate to="/" replace />
  return <>{children}</>
}
