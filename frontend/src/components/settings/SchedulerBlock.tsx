import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { Settings } from '../../../../shared/types'

interface SchedulerBlockProps {
  settings: Settings
  onUpdate: (partial: { cron: string }) => void
  isSaving: boolean
  readOnly: boolean
}

export function SchedulerBlock({ settings, onUpdate, isSaving, readOnly }: SchedulerBlockProps) {
  const { t } = useTranslation()
  const [cron, setCron] = useState(settings.cron)

  return (
    <section className="flex flex-col gap-4">
      <h2 className="font-rajdhani font-semibold text-base text-ship-primary uppercase tracking-wide">
        {t('settings.scheduler.title')}
      </h2>
      {readOnly && (
        <p className="text-xs text-ship-tertiary">{t('settings.readOnlyOperator')}</p>
      )}
      <div className="flex flex-col gap-2">
        <label className="text-xs text-[#2F5470] dark:text-ship-secondary font-rajdhani uppercase tracking-wide">
          {t('settings.scheduler.cronLabel')}
        </label>
        <div className="flex gap-2">
          <input
            type="text"
            value={cron}
            disabled={readOnly}
            onChange={e => { setCron(e.target.value) }}
            className="flex-1 rounded-lg border border-[#B8D0E4] dark:border-border-subtle bg-[#EBF2F8] dark:bg-surface-deep px-3 py-2 font-source-code text-sm text-ship-primary focus:outline-hidden focus:ring-2 focus:ring-amber disabled:opacity-50 disabled:cursor-not-allowed"
            placeholder="0 23 * * 0"
            spellCheck={false}
          />
          <button
            type="button"
            disabled={readOnly || isSaving || cron === settings.cron}
            onClick={() => { onUpdate({ cron }) }}
            className="px-4 py-2 rounded-lg bg-amber text-surface-deep font-rajdhani font-semibold text-sm uppercase tracking-wide disabled:opacity-50 disabled:cursor-not-allowed hover:bg-amber-dark transition-colors"
          >
            {t('actions.save')}
          </button>
        </div>
        <p className="text-xs text-ship-tertiary">{t('settings.scheduler.cronHint')}</p>
      </div>
    </section>
  )
}
