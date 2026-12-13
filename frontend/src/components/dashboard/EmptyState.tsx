import { useTranslation } from 'react-i18next'
import { Anchor } from 'lucide-react'

export function EmptyState() {
  const { t } = useTranslation()
  return (
    <div className="flex flex-col items-center justify-center py-20 gap-4 text-center">
      <Anchor size={40} className="text-ship-tertiary opacity-40" />
      <p className="font-rajdhani font-semibold text-ship-secondary text-lg">{t('dashboard.noStacks')}</p>
      <p className="text-sm text-ship-tertiary max-w-xs">{t('dashboard.noStacksHint')}</p>
    </div>
  )
}
