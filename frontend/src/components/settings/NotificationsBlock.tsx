import { useTranslation } from 'react-i18next'
import type { Settings } from '../../../../shared/types'
import { Toggle } from '../ui/Toggle'

interface NotificationsBlockProps {
  settings: Settings
  onUpdate: (partial: { notifications: Settings['notifications'] }) => void
  readOnly: boolean
}

export function NotificationsBlock({ settings, onUpdate, readOnly }: NotificationsBlockProps) {
  const { t } = useTranslation()

  return (
    <section className="flex flex-col gap-4">
      <h2 className="font-rajdhani font-semibold text-base text-ship-primary uppercase tracking-wide">
        {t('settings.notifications.title')}
      </h2>
      {readOnly && (
        <p className="text-xs text-ship-tertiary">{t('settings.readOnlyOperator')}</p>
      )}
      <div className="flex items-center justify-between px-4 py-3 rounded-lg bg-[#D8E8F4] dark:bg-surface-card border border-[#B8D0E4] dark:border-border-subtle">
        <span className="font-rajdhani text-sm text-ship-primary">{t('settings.notifications.ntfyEnabled')}</span>
        <Toggle
          checked={settings.notifications.ntfy.enabled}
          disabled={readOnly}
          onChange={val => {
            onUpdate({ notifications: { ntfy: { enabled: val } } })
          }}
        />
      </div>
    </section>
  )
}
