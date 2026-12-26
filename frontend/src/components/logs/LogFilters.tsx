import { useTranslation } from 'react-i18next'
import type { PortainerEnvironment } from '../../../../shared/types'
import { actorLabel } from '../../lib/logs'

interface LogFiltersProps {
  typeFilter: 'all' | 'scan' | 'deploy'
  onTypeChange: (val: 'all' | 'scan' | 'deploy') => void
  envFilter: number | null
  onEnvChange: (val: number | null) => void
  stackFilter: string
  onStackChange: (val: string) => void
  actorFilter: string
  onActorChange: (val: string) => void
  environments: PortainerEnvironment[]
  availableStacks: string[]
  availableActors: string[]
}

export function LogFilters({
  typeFilter, onTypeChange,
  envFilter, onEnvChange,
  stackFilter, onStackChange,
  actorFilter, onActorChange,
  environments, availableStacks, availableActors,
}: LogFiltersProps) {
  const { t } = useTranslation()

  const types = [
    { value: 'all'    as const, label: t('logs.filterAll') },
    { value: 'scan'   as const, label: t('logs.filterScan') },
    { value: 'deploy' as const, label: t('logs.filterDeploy') },
  ]

  return (
    <div className="flex flex-wrap items-center gap-3">
      {/* Type filter - button group */}
      <div className="flex max-w-full flex-wrap rounded-lg border border-[#B0C8DC] dark:border-border-subtle overflow-hidden">
        {types.map(({ value, label }) => (
          <button
            key={value}
            type="button"
            onClick={() => { onTypeChange(value) }}
            className={[
              'px-3 py-1.5 text-xs font-rajdhani font-semibold uppercase tracking-wide transition-colors',
              typeFilter === value
                ? 'bg-amber text-surface-deep'
                : 'text-[#2A4A6A] dark:text-ship-secondary hover:text-[#0D1B2A] dark:hover:text-ship-primary bg-[#D6E4EF] dark:bg-surface-primary',
            ].join(' ')}
          >
            {label}
          </button>
        ))}
      </div>

      {/* Environment filter */}
      <select
        value={envFilter ?? ''}
        onChange={e => { onEnvChange(e.target.value ? parseInt(e.target.value, 10) : null) }}
        className="min-w-0 max-w-full truncate rounded-lg border border-[#B0C8DC] dark:border-border-subtle bg-[#D6E4EF] dark:bg-surface-primary px-3 py-1.5 text-xs text-[#0D1B2A] dark:text-ship-primary font-rajdhani focus:outline-none focus:ring-2 focus:ring-amber"
        aria-label={t('logs.filterEnvironment')}
      >
        <option value="">{t('logs.allEnvironments')}</option>
        {environments.map(env => (
          <option key={env.id} value={env.id}>{env.name}</option>
        ))}
      </select>

      {/* Stack filter */}
      <select
        value={stackFilter}
        onChange={e => { onStackChange(e.target.value) }}
        className="min-w-0 max-w-full truncate rounded-lg border border-[#B0C8DC] dark:border-border-subtle bg-[#D6E4EF] dark:bg-surface-primary px-3 py-1.5 text-xs text-[#0D1B2A] dark:text-ship-primary font-rajdhani focus:outline-none focus:ring-2 focus:ring-amber"
        aria-label={t('logs.filterStack')}
      >
        <option value="">{t('logs.allStacks')}</option>
        {availableStacks.map(name => (
          <option key={name} value={name}>{name}</option>
        ))}
      </select>

      {/* Actor filter */}
      <select
        value={actorFilter}
        onChange={e => { onActorChange(e.target.value) }}
        className="min-w-0 max-w-full truncate rounded-lg border border-[#B0C8DC] dark:border-border-subtle bg-[#D6E4EF] dark:bg-surface-primary px-3 py-1.5 text-xs text-[#0D1B2A] dark:text-ship-primary font-rajdhani focus:outline-none focus:ring-2 focus:ring-amber"
        aria-label={t('logs.filterActor')}
      >
        <option value="">{t('logs.allActors')}</option>
        {availableActors.map(actor => (
          <option key={actor} value={actor}>{actorLabel(t, actor)}</option>
        ))}
      </select>
    </div>
  )
}
