import { useTranslation } from 'react-i18next'
import { dateLocale, formatDayMonthTime, formatTime } from '../../lib/format'
import type { FetchFailure, ImageInfo, UntrackedReason } from '../../../../shared/types'
import { imageStatus } from '../../../../shared/statusPriority'
import { isPinnedTag } from '../../../../shared/imageTag'
import { LLM_SUMMARIES_ENABLED } from '../../../../shared/features'
import { StatusBadge } from './StatusBadge'
import { ChevronDown, ChevronUp, RefreshCw } from 'lucide-react'
import { useState } from 'react'
import { useImageRecheck } from '../../hooks/useStacks'
import { useToastStore } from '../ui/Toast'

interface StackCardDetailProps {
  images: ImageInfo[]
  environmentId: number
}

export function StackCardDetail({ images, environmentId }: StackCardDetailProps) {
  const { t } = useTranslation()

  return (
    <div className="mt-3 flex flex-col gap-2 border-t border-border-subtle pt-3">
      {images.map(img => (
        <ImageRow key={img.name} img={img} t={t} environmentId={environmentId} />
      ))}
    </div>
  )
}

// Refus définitifs, chacun avec sa cause ; toute autre panne : « Registre injoignable ».
const DEFINITIVE_FAILURE_KEY: Partial<Record<FetchFailure, string>> = {
  registry: 'stack.fetchError.registry',
  'redirect-refused': 'stack.fetchError.redirectRefused',
}

const UNTRACKED_REASON_KEY: Record<UntrackedReason, string> = {
  absent: 'stack.registryAbsent',
  local: 'stack.builtLocally',
  unmanaged: 'stack.notManaged',
  'digest-pinned': 'stack.digestPinned',
}

// Notes sous le badge d'une image, affichées sous l'image (détail d'une stack multi-services, ou carte
// d'une stack à un service) : par quel registre elle a été vérifiée quand ce n'est pas celui de son
// nom (relais Docker Hub), puis la cause d'un « Erreur » (pourquoi, et quand ShipKeeper réessaie), ou
// la raison d'un statut conservé ou « Non surveillée » quand le registre n'a pas répondu comme attendu.
export function ImageStatusNote({ img }: { img: ImageInfo }) {
  const { t } = useTranslation()
  return (
    <>
      {img.verifiedVia === 'dockerhub' && <p className="text-xs text-badge-muted-fg">{t('stack.verifiedViaDockerHub')}</p>}
      <ImageStatusReason img={img} />
    </>
  )
}

function ImageStatusReason({ img }: { img: ImageInfo }) {
  const { t, i18n } = useTranslation()
  // Réponse du registre, pas une panne : « Non surveillée » avec sa raison.
  if (img.untrackedReason !== null) {
    return <p className="text-xs text-badge-muted-fg">{t(UNTRACKED_REASON_KEY[img.untrackedReason])}</p>
  }
  if (img.fetchError === null) return null
  const locale = dateLocale(i18n.language)

  // Panne passagère (limite de débit, registre injoignable) avec une donnée précédente valide : le
  // statut calculé reste affiché, la panne n'est qu'une indication secondaire datée de cette donnée.
  if (!img.hasError) {
    const key = img.fetchError === 'rate-limited' ? 'rateLimitedLastData' : 'failedLastData'
    const text = img.lastValidDataAt !== null
      ? t(`stack.fetchError.${key}`, {
          date: formatDayMonthTime(img.lastValidDataAt, locale),
        })
      : t(`stack.fetchError.${key}Undated`)
    return <p className="text-xs text-badge-muted-fg">{text}</p>
  }

  let text: string
  if (img.fetchError === 'rate-limited') {
    const until = img.rateLimitedUntil
    text = until !== null && new Date(until).getTime() > Date.now()
      ? t('stack.fetchError.rateLimited', { time: formatTime(until, locale) })
      : t('stack.fetchError.rateLimitedRetrying')
  } else {
    text = t(DEFINITIVE_FAILURE_KEY[img.fetchError] ?? 'stack.fetchError.failed')
  }

  return <p className="text-xs text-badge-error-fg">{text}</p>
}

function ImageRow({
  img,
  t,
  environmentId,
}: {
  img: ImageInfo
  t: ReturnType<typeof useTranslation>['t']
  environmentId: number
}) {
  const [summaryOpen, setSummaryOpen] = useState(false)
  const status = imageStatus(img)
  const recheck = useImageRecheck()
  const addToast = useToastStore(s => s.addToast)
  const showRecheck = status === 'anchor-check' || status === 'anchor-lost'

  const handleRecheck = () => {
    recheck.mutate(
      { imageName: img.cacheKey, environmentId },
      {
        onError: (err: unknown) => {
          if (err instanceof Error && err.message === 'RECHECK_IN_PROGRESS') {
            addToast(t('stack.recheckInProgress'), 'info', 3000)
            return
          }
          addToast(t('stack.recheckError'), 'error', 0)
        },
      }
    )
  }

  return (
    <div className="flex flex-col gap-1 rounded-lg bg-surface-primary px-3 py-2">
      <div className="flex items-center justify-between gap-2">
        <span className="font-source-code text-xs text-ship-secondary wrap-break-word flex-1 min-w-0">
          {img.name}
        </span>
        <StatusBadge status={status} pinnedTag={!img.isUntracked && isPinnedTag(img.currentTag)} />
      </div>

      <ImageStatusNote img={img} />

      {showRecheck && (
        <button
          type="button"
          disabled={recheck.isPending}
          onClick={handleRecheck}
          className="flex items-center gap-1 self-start text-xs text-sky hover:text-ship-primary transition-colors focus:outline-hidden disabled:opacity-50 disabled:cursor-not-allowed"
        >
          <RefreshCw size={12} className={recheck.isPending ? 'animate-spin' : ''} />
          {t('actions.recheckNow')}
        </button>
      )}

      {img.hasUpdate && img.semverLatest !== null && (
        <p className="font-source-code text-xs text-ship-tertiary">
          {img.currentTag}
          <span className="mx-1 text-amber">→</span>
          <span className="text-badge-ok-fg">{img.semverLatest}</span>
        </p>
      )}

      {/* Résumés LLM retirés de la V1 (T11) : un résumé déjà stocké, inventé faute de changelog, n'est plus affiché. */}
      {LLM_SUMMARIES_ENABLED && img.llmSummary !== null && (
        <div>
          <button
            type="button"
            onClick={() => { setSummaryOpen(o => !o) }}
            className="flex items-center gap-1 text-xs text-sky hover:text-ship-primary transition-colors focus:outline-hidden"
          >
            <span className="font-rajdhani font-semibold uppercase tracking-wide">AI</span>
            {summaryOpen ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
            {t('stack.aiSummary')}
          </button>
          {summaryOpen && (
            <p className="mt-1 text-xs text-ship-secondary leading-relaxed">{img.llmSummary}</p>
          )}
        </div>
      )}
    </div>
  )
}
