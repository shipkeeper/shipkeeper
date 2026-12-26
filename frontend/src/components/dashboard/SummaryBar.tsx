import { useTranslation } from 'react-i18next'
import { countStacksToHoist } from '../../lib/stackCounts'
import type { Stack } from '../../../../shared/types'

interface SummaryBarProps {
  stacks: Stack[]
}

export function SummaryBar({ stacks }: SummaryBarProps) {
  const { t } = useTranslation()

  const total     = stacks.length
  const upToDate  = stacks.filter(s => s.status === 'up-to-date').length
  const updates   = countStacksToHoist(stacks)
  const errors    = stacks.filter(s => s.status === 'error').length
  const untracked = stacks.filter(s => s.status === 'untracked').length

  const items = [
    { count: total,     label: t('dashboard.summaryTotal'),     color: 'text-ship-primary' },
    { count: upToDate,  label: t('dashboard.summaryUpToDate'),  color: 'text-badge-ok-fg' },
    { count: updates,   label: t('dashboard.summaryUpdates'),   color: 'text-badge-update-fg' },
    { count: errors,    label: t('dashboard.summaryErrors'),    color: 'text-badge-error-fg' },
    { count: untracked, label: t('dashboard.summaryUntracked'), color: 'text-badge-muted-fg' },
  ]

  return (
    <div className="flex flex-wrap items-center gap-x-6 gap-y-3 px-4 py-3 bg-surface-card border border-border-subtle rounded-xl">
      {items.map(({ count, label, color }) => (
        <div key={label} className="flex flex-col items-center min-w-[48px]">
          <span className={`font-rajdhani font-bold text-2xl leading-none ${color}`}>{count}</span>
          <span className="text-xs text-ship-tertiary mt-0.5 whitespace-nowrap">{label}</span>
        </div>
      ))}
    </div>
  )
}
