import { useEffect } from 'react'
import { useTranslation } from 'react-i18next'
import { create } from 'zustand'
import { X, CheckCircle, AlertCircle, Info } from 'lucide-react'
import { safeRandomUUID } from '../../lib/uuid'

type ToastType = 'success' | 'error' | 'info'

interface Toast {
  id: string
  message: string
  type: ToastType
  duration?: number
}

interface ToastState {
  toasts: Toast[]
  addToast: (message: string, type: ToastType, duration?: number) => void
  removeToast: (id: string) => void
}

export const useToastStore = create<ToastState>(set => ({
  toasts: [],
  addToast: (message, type, duration) => {
    const id = safeRandomUUID()
    set(s => ({ toasts: [...s.toasts, { id, message, type, duration }] }))
  },
  removeToast: id => set(s => ({ toasts: s.toasts.filter(t => t.id !== id) })),
}))

function ToastItem({ toast }: { toast: Toast }) {
  const { t } = useTranslation()
  const removeToast = useToastStore(s => s.removeToast)

  useEffect(() => {
    if (toast.duration === 0) return
    const ms = toast.duration ?? (toast.type === 'error' ? 0 : 3000)
    if (ms === 0) return
    const id = setTimeout(() => { removeToast(toast.id) }, ms)
    return () => { clearTimeout(id) }
  }, [toast.id, toast.type, toast.duration, removeToast])

  const icon = {
    success: <CheckCircle size={16} className="text-badge-ok-fg shrink-0" />,
    error:   <AlertCircle size={16} className="text-badge-error-fg shrink-0" />,
    info:    <Info size={16} className="text-sky shrink-0" />,
  }[toast.type]

  const bg = {
    success: 'border-badge-ok-fg/30 bg-badge-ok',
    error:   'border-badge-error-fg/30 bg-badge-error',
    info:    'border-sky/30 bg-surface-card',
  }[toast.type]

  return (
    <div className={`flex items-center gap-3 px-4 py-3 rounded-lg border shadow-lg text-sm font-rajdhani ${bg}`}>
      {icon}
      <span className="flex-1 text-ship-primary">{toast.message}</span>
      <button
        type="button"
        onClick={() => { removeToast(toast.id) }}
        className="text-ship-tertiary hover:text-ship-primary transition-colors focus:outline-hidden"
        aria-label={t('actions.close')}
      >
        <X size={14} />
      </button>
    </div>
  )
}

export function ToastContainer() {
  const toasts = useToastStore(s => s.toasts)
  if (toasts.length === 0) return null
  return (
    <div className="fixed bottom-4 right-4 z-50 flex flex-col gap-2 w-80 max-w-[calc(100vw-2rem)]">
      {toasts.map(t => <ToastItem key={t.id} toast={t} />)}
    </div>
  )
}
