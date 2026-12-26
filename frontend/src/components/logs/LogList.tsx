import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Search, Anchor, ChevronDown, ChevronUp } from 'lucide-react'
import type { LogEntry } from '../../../../shared/types'
import { dateLocale, formatDuration, formatTime } from '../../lib/format'
import { actorLabel } from '../../lib/logs'

interface LogListProps {
  logs: LogEntry[]
}

const PAGE_SIZE = 200

function formatDate(iso: string, locale: string): string {
  return new Date(iso).toLocaleDateString(locale, {
    weekday: 'long', day: '2-digit', month: 'long', year: 'numeric',
  })
}

function groupByDay(logs: LogEntry[]): Array<{ date: string; entries: LogEntry[] }> {
  const map = new Map<string, LogEntry[]>()
  for (const log of logs) {
    const day = new Date(log.started_at).toDateString()
    const group = map.get(day) ?? []
    group.push(log)
    map.set(day, group)
  }
  return Array.from(map.entries()).map(([, entries]) => ({
    date: entries[0].started_at,
    entries,
  }))
}

function LogRow({ log, locale }: { log: LogEntry; locale: string }) {
  const { t } = useTranslation()
  const [expanded, setExpanded] = useState(false)
  const isScan = log.type === 'scan'

  const statusColor = log.status === 'success' || log.status === 'completed'
    ? 'text-badge-ok-fg'
    : log.status === 'error'
      ? 'text-badge-error-fg'
      : log.status === 'unknown'
        ? 'text-badge-update-fg'
        : 'text-ship-secondary'
  // Statut traduit (logs.status.*) ; un statut sans traduction s'affiche tel quel.
  const statusLabel = t(`logs.status.${log.status}`, { defaultValue: log.status })

  const durationMs = log.details?.['duration_ms']
  const duration = typeof durationMs === 'number' ? formatDuration(durationMs) : null

  // Raw ms is never shown to the user - expanded view gets the formatted duration too
  const displayDetails = log.details && typeof durationMs === 'number'
    ? { ...log.details, duration_ms: duration }
    : log.details

  return (
    <div className="border-b border-[#B0C8DC] dark:border-border-subtle last:border-0">
      <button
        type="button"
        className="w-full flex items-center gap-3 px-4 py-3 hover:bg-[#C8DFF0] dark:hover:bg-surface-card transition-colors text-left"
        onClick={() => { if (log.details !== undefined) setExpanded(o => !o) }}
      >
        <div className={`flex-shrink-0 ${isScan ? 'text-sky' : 'text-amber'}`}>
          {isScan ? <Search size={14} /> : <Anchor size={14} />}
        </div>
        <div className="flex-1 min-w-0 flex flex-wrap items-center gap-x-3 gap-y-0.5">
          <span className={`font-rajdhani font-semibold text-xs uppercase tracking-wide ${statusColor}`}>
            {statusLabel}
          </span>
          <span className="text-xs text-ship-secondary font-rajdhani truncate">{log.environment}</span>
          <span className="text-xs text-ship-tertiary font-rajdhani truncate">{actorLabel(t, log.actor)}</span>
          {duration !== null && (
            <span className="text-xs text-ship-tertiary font-source-code flex-shrink-0">{duration}</span>
          )}
        </div>
        <span className="text-xs text-ship-tertiary font-source-code flex-shrink-0">
          {formatTime(log.started_at, locale)}
        </span>
        {log.details !== undefined && (
          <span className="text-ship-tertiary flex-shrink-0">
            {expanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
          </span>
        )}
      </button>
      {expanded && displayDetails !== undefined && (
        <pre className="px-4 pb-3 text-xs font-source-code text-ship-tertiary whitespace-pre-wrap overflow-x-auto">
          {JSON.stringify(displayDetails, null, 2)}
        </pre>
      )}
    </div>
  )
}

export function LogList({ logs }: LogListProps) {
  const { t, i18n } = useTranslation()
  const [visible, setVisible] = useState(PAGE_SIZE)
  const locale = dateLocale(i18n.language)

  const sliced = logs.slice(0, visible)
  const groups = groupByDay(sliced)

  if (logs.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center py-16 gap-3 text-center">
        <Search size={32} className="text-ship-tertiary opacity-30" />
        <p className="font-rajdhani text-ship-secondary">{t('logs.empty')}</p>
      </div>
    )
  }

  return (
    <div className="flex flex-col rounded-xl border border-[#B0C8DC] dark:border-border-subtle overflow-hidden bg-[#D8E8F4] dark:bg-surface-card">
      {groups.map(({ date, entries }) => (
        <div key={date}>
          <div className="px-4 py-2 bg-[#C8DFF0] dark:bg-surface-primary border-b border-[#B0C8DC] dark:border-border-subtle">
            <span className="text-xs font-rajdhani font-semibold text-ship-tertiary uppercase tracking-wide">
              {formatDate(date, locale)}
            </span>
          </div>
          {entries.map(log => (
            <LogRow key={log.id} log={log} locale={locale} />
          ))}
        </div>
      ))}
      {logs.length > visible && (
        <button
          type="button"
          onClick={() => { setVisible(v => v + PAGE_SIZE) }}
          className="px-4 py-3 text-sm font-rajdhani text-[#2A4A6A] dark:text-ship-secondary hover:text-[#0D1B2A] dark:hover:text-ship-primary transition-colors border-t border-[#B0C8DC] dark:border-border-subtle"
        >
          {t('logs.loadMore', { count: Math.min(PAGE_SIZE, logs.length - visible) })}
        </button>
      )}
    </div>
  )
}
