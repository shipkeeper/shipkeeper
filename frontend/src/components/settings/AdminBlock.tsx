import { useTranslation } from 'react-i18next'
import { NavLink } from 'react-router-dom'
import { Users } from 'lucide-react'

export function AdminBlock() {
  const { t } = useTranslation()

  return (
    <section className="flex flex-col gap-4">
      <h2 className="font-rajdhani font-semibold text-base text-ship-primary uppercase tracking-wide">
        {t('admin.title')}
      </h2>
      <NavLink
        to="/admin"
        className="flex items-center gap-3 px-4 py-3 rounded-lg border border-[#B8D0E4] dark:border-border-subtle bg-[#D8E8F4] dark:bg-surface-card hover:border-amber hover:text-amber text-[#2F5470] dark:text-ship-secondary transition-colors w-fit"
      >
        <Users size={16} />
        <span className="font-rajdhani text-sm">{t('admin.manageUsers')}</span>
      </NavLink>
    </section>
  )
}
