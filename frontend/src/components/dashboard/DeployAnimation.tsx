import { useTranslation } from 'react-i18next'
import { Anchor, CheckCircle2, HelpCircle } from 'lucide-react'

export type DeployState =
  | 'idle'
  | 'launching'
  | 'crane'
  | 'in-progress-message'
  | 'late-running'
  | 'success'
  | 'error'
  // Polling itself broke (network/404/500) or the job outlived its DEPLOY_TIMEOUT_SECONDS
  // deadline without reaching a terminal status - distinct from 'error', which means the
  // backend confirmed the deploy failed. Here the deploy's real outcome is unknown.
  | 'statusUnknown'

interface DeployAnimationProps {
  state: DeployState
  stackName: string
}

// Ground pile - containers appear one by one, staggered across the ~8s crane state
// (see CRANE_DURATION_MS in StackCard.tsx)
const STACK_CONTAINERS = [
  { y: 83, delay: '0s' },
  { y: 71, delay: '1.8s' },
  { y: 59, delay: '3.6s' },
  { y: 47, delay: '5.4s' },
]

function CraneSVG() {
  return (
    <svg
      viewBox="0 0 120 100"
      className="w-32 h-28 text-crane"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <g className="animate-crane-sway origin-bottom">
        {/* Tower */}
        <line x1="40" y1="95" x2="40" y2="20" />
        {/* Boom */}
        <line x1="40" y1="25" x2="100" y2="25" />
        {/* Counter weight */}
        <line x1="40" y1="25" x2="15" y2="35" />
        <rect x="10" y="35" width="14" height="10" rx="1" className="fill-crane/30" />
        {/* Cable */}
        <line x1="80" y1="25" x2="80" y2="58" />
        {/* Hoisted container */}
        <rect x="65" y="58" width="30" height="20" rx="2" className="fill-amber/20 stroke-amber" />
        <line x1="73" y1="58" x2="73" y2="78" strokeWidth="1" className="stroke-amber/40" />
        <line x1="87" y1="58" x2="87" y2="78" strokeWidth="1" className="stroke-amber/40" />
      </g>
      {/* Ground pile - one container fades/slides in per stagger step */}
      {STACK_CONTAINERS.map(({ y, delay }) => (
        <rect
          key={y}
          x="97"
          y={y}
          width="22"
          height="12"
          rx="1.5"
          className="fill-amber/20 stroke-amber animate-container-stack opacity-0"
          style={{ animationDelay: delay }}
        />
      ))}
      {/* Base */}
      <line x1="28" y1="95" x2="52" y2="95" />
      <line x1="24" y1="95" x2="28" y2="85" />
      <line x1="52" y1="85" x2="56" y2="95" />
    </svg>
  )
}

export function DeployAnimation({ state, stackName }: DeployAnimationProps) {
  const { t } = useTranslation()

  if (state === 'idle') return null

  if (state === 'launching') {
    const chars = stackName.split('')
    return (
      <div className="flex flex-col items-center gap-4 py-6" aria-live="polite">
        <Anchor size={28} className="text-amber" />
        <div className="flex gap-0.5" aria-hidden="true">
          {chars.map((ch, i) => (
            <span
              key={i}
              className="inline-block font-rajdhani font-bold text-xl text-ship-primary animate-letter-rise"
              style={{ animationDelay: `${i * 0.05}s` }}
            >
              {ch === ' ' ? ' ' : ch}
            </span>
          ))}
        </div>
      </div>
    )
  }

  if (state === 'crane') {
    return (
      <div className="flex flex-col items-center gap-4 py-6" aria-live="polite">
        <CraneSVG />
        <p className="font-rajdhani text-sm text-ship-secondary uppercase tracking-wide">
          {t('deploy.craneActive')}
        </p>
      </div>
    )
  }

  if (state === 'in-progress-message') {
    return (
      <div className="flex flex-col items-center gap-3 py-8 text-center" aria-live="polite">
        <Anchor size={28} className="text-amber" />
        <p className="font-rajdhani font-semibold text-ship-primary">
          {t('deploy.inProgress')}
        </p>
        <p className="text-sm text-ship-secondary">{t('deploy.notified')}</p>
      </div>
    )
  }

  if (state === 'late-running') {
    return (
      <div className="flex flex-col items-center gap-4 py-8" aria-live="polite">
        <Anchor size={28} className="text-ship-tertiary animate-pulse" />
        <p className="font-rajdhani text-sm text-ship-tertiary uppercase tracking-wide">
          {t('deploy.lateRunning')}
        </p>
      </div>
    )
  }

  if (state === 'success') {
    return (
      <div className="flex flex-col items-center gap-3 py-6" aria-live="polite">
        <CheckCircle2 size={32} className="text-badge-ok-fg" />
        <p className="font-rajdhani font-bold text-badge-ok-fg uppercase tracking-wider text-sm">
          {t('deploy.stackAnchored')}
        </p>
      </div>
    )
  }

  if (state === 'statusUnknown') {
    return (
      <div className="flex flex-col items-center gap-3 py-6" aria-live="polite">
        <HelpCircle size={28} className="text-ship-tertiary" />
        <p className="font-rajdhani font-semibold text-ship-tertiary uppercase tracking-wider text-sm">
          {t('deploy.statusUnknown')}
        </p>
      </div>
    )
  }

  return null
}
