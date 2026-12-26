import { useCallback, useEffect, useRef } from 'react'
import { NavLink } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import {
  LayoutDashboard, ScrollText, Settings, Users,
  ChevronLeft, ChevronRight, Anchor,
  LogOut, type LucideIcon,
} from 'lucide-react'
import { useAuthStore } from '../../stores/auth'
import { apiFetch } from '../../lib/api'
import { useAbout } from '../../hooks/useAbout'
import { VersionLabel, formatVersion } from './VersionLabel'
import { isNarrowScreen } from '../../lib/narrowScreen'

interface SidebarProps {
  collapsed: boolean
  onToggle: () => void
  // Ferme la sidebar superposée sur écran étroit, sans mémoriser de choix (voir Layout.tsx).
  onDismiss: () => void
}

interface NavItem {
  to: string
  end?: boolean
  icon: LucideIcon
  labelKey: string
}

const NAV_ITEMS: NavItem[] = [
  { to: '/', end: true, icon: LayoutDashboard, labelKey: 'nav.dashboard' },
  { to: '/logs',        icon: ScrollText,       labelKey: 'nav.logs' },
  { to: '/settings',    icon: Settings,         labelKey: 'nav.settings' },
]

export function Sidebar({ collapsed, onToggle, onDismiss }: SidebarProps) {
  const { t } = useTranslation()
  const user = useAuthStore(s => s.user)
  const { data: about } = useAbout()
  const toggleRef = useRef<HTMLButtonElement>(null)

  // Fond ou Échap : ferme le menu superposé et rend le focus au bouton qui le rouvre. Sans effet sur grand écran.
  const dismissOverlay = useCallback(() => {
    if (!isNarrowScreen()) return
    onDismiss()
    toggleRef.current?.focus()
  }, [onDismiss])

  useEffect(() => {
    if (collapsed) return
    const closeOnEscape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') dismissOverlay()
    }
    document.addEventListener('keydown', closeOnEscape)
    return () => { document.removeEventListener('keydown', closeOnEscape) }
  }, [collapsed, dismissOverlay])

  const handleLogout = () => {
    void (async () => {
      await apiFetch('/api/auth/logout', { method: 'POST' })
      // Hard navigation, not react-router's navigate(). <BrowserRouter> (App.tsx) keeps its own
      // location state, updated via history.listen() and unconditionally wrapped in
      // React.startTransition() - independent of any option passed to navigate() (that option
      // only reaches the RouterProvider/data-router path, which this app doesn't use) and not
      // overridable by wrapping the call in flushSync() either, since flushSync cannot force a
      // transition-priority update to resolve synchronously. Any SPA-level navigate() call here,
      // synchronous or not, races a client-side auth-store clear against a nested
      // <ProtectedRoute minRole="..."> that's still mounted on the old route, producing a
      // visible flash to "/" before the route change lands (confirmed by reproduction; see
      // commit history / PR discussion for the empirical trace).
      // A full reload sidesteps the whole SPA transition machinery. clearAuth() is intentionally
      // NOT called here: the store is in-memory only (no zustand `persist` - see stores/auth.ts)
      // and gets reset to its initial state for free when the fresh page loads.
      window.location.assign('/login')
    })()
  }

  const navClass = ({ isActive }: { isActive: boolean }) =>
    `flex items-center gap-3 rounded-lg px-3 py-2 text-sm transition-colors ${
      isActive
        ? 'bg-amber/10 text-amber font-rajdhani font-semibold'
        : 'text-[#2A4A6A] dark:text-ship-secondary hover:text-surface-primary dark:hover:text-ship-primary hover:bg-[#C8DFF0] dark:hover:bg-surface-card font-rajdhani'
    }`

  // Sous sm, la sidebar dépliée se superpose au contenu (fixed) au lieu de le réduire : sinon le contenu n'aurait plus
  // que 182 px à 390 px de large. Un espaceur garde dans le flux la place de la sidebar repliée.
  return (
    <>
    {!collapsed && <div aria-hidden="true" className="w-16 shrink-0 sm:hidden" />}
    <aside
      className={`shrink-0 border-r border-[#B0C8DC] dark:border-border-subtle bg-[#EBF2F8] dark:bg-surface-deep flex flex-col transition-all duration-200 ${
        collapsed ? 'w-16' : 'w-52 max-sm:fixed max-sm:inset-y-0 max-sm:left-0 max-sm:z-40 max-sm:shadow-xl'
      }`}
    >
      {/* Logo, puis la version. h-16 comme la barre de titre (Topbar.tsx), pour aligner leurs bordures. Repliée : la
          version reste lisible dans le title de l'ancre et sur la page Compte. */}
      <div className={`flex h-16 items-center border-b border-[#B0C8DC] dark:border-border-subtle px-4 ${
        collapsed ? 'justify-center' : 'gap-2'
      }`}>
        {collapsed ? (
          <span
            role="img"
            title={about ? `ShipKeeper ${formatVersion(about.version)}` : 'ShipKeeper'}
            aria-label={about ? `ShipKeeper ${formatVersion(about.version)}` : 'ShipKeeper'}
          >
            <Anchor size={20} className="text-amber shrink-0" aria-hidden="true" />
          </span>
        ) : (
          <>
            <Anchor size={20} className="text-amber shrink-0" />
            <div className="flex min-w-0 flex-col leading-tight">
              <span className="text-lg font-bold font-rajdhani text-amber tracking-wide">ShipKeeper</span>
              {about && (
                <VersionLabel
                  version={about.version}
                  className="text-xs text-ship-tertiary hover:text-surface-primary dark:hover:text-ship-primary"
                />
              )}
            </div>
          </>
        )}
      </div>

      {/* Nav */}
      <nav className="flex-1 px-2 py-4 space-y-1" aria-label={t('nav.main')}>
        {NAV_ITEMS.map(({ to, end, icon: Icon, labelKey }) => (
          <NavLink
            key={to}
            to={to}
            end={end}
            className={navClass}
            title={collapsed ? t(labelKey) : undefined}
            aria-label={collapsed ? t(labelKey) : undefined}
          >
            <Icon size={16} className="shrink-0" />
            {!collapsed && <span>{t(labelKey)}</span>}
          </NavLink>
        ))}
        {user?.role === 'admin' && (
          <NavLink
            to="/admin"
            className={navClass}
            title={collapsed ? t('nav.admin') : undefined}
            aria-label={collapsed ? t('nav.admin') : undefined}
          >
            <Users size={16} className="shrink-0" />
            {!collapsed && <span>{t('nav.admin')}</span>}
          </NavLink>
        )}
      </nav>

      {/* Footer */}
      <div className="border-t border-[#B0C8DC] dark:border-border-subtle">
        {!collapsed && (
          <div className="flex items-center justify-between px-4 py-3">
            <NavLink
              to="/account"
              className="text-xs text-ship-tertiary dark:text-ship-tertiary truncate font-rajdhani hover:text-surface-primary dark:hover:text-ship-primary transition-colors"
              title={t('account.title')}
            >
              {user?.username}
            </NavLink>
            <button
              type="button"
              onClick={handleLogout}
              className="text-ship-tertiary dark:text-ship-tertiary hover:text-surface-primary dark:hover:text-ship-primary transition-colors focus:outline-hidden"
              title={t('auth.logout')}
              aria-label={t('auth.logout')}
            >
              <LogOut size={14} />
            </button>
          </div>
        )}
        {collapsed && (
          <div className="flex justify-center py-2">
            <button
              type="button"
              onClick={handleLogout}
              className="text-ship-tertiary dark:text-ship-tertiary hover:text-[#2A4A6A] dark:hover:text-ship-secondary transition-colors focus:outline-hidden"
              title={t('auth.logout')}
              aria-label={t('auth.logout')}
            >
              <LogOut size={14} />
            </button>
          </div>
        )}
        <button
          ref={toggleRef}
          type="button"
          onClick={onToggle}
          className="flex w-full items-center justify-center border-t border-[#B0C8DC] dark:border-border-subtle py-2
            text-ship-tertiary dark:text-ship-tertiary hover:text-[#2A4A6A] dark:hover:text-ship-secondary transition-colors focus:outline-hidden"
          aria-label={collapsed ? t('nav.expand') : t('nav.collapse')}
        >
          {collapsed ? <ChevronRight size={14} /> : <ChevronLeft size={14} />}
        </button>
      </div>
    </aside>
    {/* Fond assombri du menu superposé (sous sm) : après la sidebar dans l'ordre de tabulation. */}
    {!collapsed && (
      <button
        type="button"
        onClick={dismissOverlay}
        aria-label={t('nav.closeMenu')}
        className="fixed inset-0 z-30 bg-black/50 sm:hidden focus:outline-hidden"
      />
    )}
    </>
  )
}
