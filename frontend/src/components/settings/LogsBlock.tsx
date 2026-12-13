import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { Settings } from '../../../../shared/types'

interface LogsBlockProps {
  settings: Settings
  onUpdate: (partial: { logRetention: number }) => void
  isSaving: boolean
  readOnly: boolean
}

export function LogsBlock({ settings, onUpdate, isSaving, readOnly }: LogsBlockProps) {
  const { t } = useTranslation()
  const [days, setDays] = useState(String(settings.logRetention))

  return (
    <section className="flex flex-col gap-4">
      <h2 className="font-rajdhani font-semibold text-base text-ship-primary uppercase tracking-wide">
        {t('settings.logs.title')}
      </h2>
      {readOnly && (
        <p className="text-xs text-ship-tertiary">{t('settings.readOnlyAdmin')}</p>
      )}
      <div className="flex items-center gap-3">
        <label className="text-sm text-[#2F5470] dark:text-ship-secondary font-rajdhani shrink-0">
          {t('settings.logs.retentionLabel')}
        </label>
        <input
          type="number"
          min={1}
          max={365}
          value={days}
          disabled={readOnly}
          onChange={e => { setDays(e.target.value) }}
          className="w-24 rounded-lg border border-[#B8D0E4] dark:border-border-subtle bg-[#EBF2F8] dark:bg-surface-deep px-3 py-2 font-source-code text-sm text-ship-primary focus:outline-hidden focus:ring-2 focus:ring-amber text-center disabled:opacity-50 disabled:cursor-not-allowed"
        />
        <span className="text-sm text-ship-tertiary font-rajdhani">{t('settings.logs.days')}</span>
        <button
          type="button"
          disabled={readOnly || isSaving || days === String(settings.logRetention)}
          onClick={() => {
            const parsed = parseInt(days, 10)
            if (!isNaN(parsed) && parsed > 0) onUpdate({ logRetention: parsed })
          }}
          className="px-4 py-2 rounded-lg bg-amber text-surface-deep font-rajdhani font-semibold text-sm uppercase tracking-wide disabled:opacity-50 disabled:cursor-not-allowed hover:bg-amber-dark transition-colors"
        >
          {t('actions.save')}
        </button>
      </div>
    </section>
  )
}
