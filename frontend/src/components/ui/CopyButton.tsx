import { useState, useRef, useEffect } from 'react'
import { useTranslation } from 'react-i18next'
import { Copy, Check, X } from 'lucide-react'
import { safeCopyToClipboard } from '../../lib/clipboard'

interface CopyButtonProps {
  text: string
}

type CopyState = 'idle' | 'copied' | 'failed'

export function CopyButton({ text }: CopyButtonProps) {
  const { t } = useTranslation()
  const [state, setState] = useState<CopyState>('idle')
  const resetTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => () => {
    if (resetTimeoutRef.current !== null) clearTimeout(resetTimeoutRef.current)
  }, [])

  const onClick = () => {
    void safeCopyToClipboard(text).then(success => {
      if (resetTimeoutRef.current !== null) clearTimeout(resetTimeoutRef.current)
      setState(success ? 'copied' : 'failed')
      resetTimeoutRef.current = setTimeout(() => { setState('idle') }, 2000)
    })
  }

  const stateUi = {
    idle: { icon: <Copy size={14} />, label: t('actions.copy') },
    copied: { icon: <Check size={14} />, label: t('actions.copied') },
    failed: { icon: <X size={14} />, label: t('actions.copyFailed') },
  }[state]

  return (
    <button
      type="button"
      onClick={onClick}
      className="inline-flex items-center gap-1.5 text-xs font-rajdhani text-ship-tertiary hover:text-ship-primary transition-colors focus:outline-hidden focus:ring-2 focus:ring-amber rounded-sm"
    >
      {stateUi.icon}
      {stateUi.label}
    </button>
  )
}
