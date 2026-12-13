import { useEffect, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { X } from 'lucide-react'

interface ModalProps {
  isOpen: boolean
  onClose: () => void
  title?: string
  children: ReactNode
  dismissOnBackdrop?: boolean
}

export function Modal({ isOpen, onClose, title, children, dismissOnBackdrop = true }: ModalProps) {
  useEffect(() => {
    if (!isOpen) return
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    document.addEventListener('keydown', onKey)
    return () => { document.removeEventListener('keydown', onKey) }
  }, [isOpen, onClose])

  if (!isOpen) return null

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center"
      aria-modal="true"
      role="dialog"
      aria-labelledby={title ? 'modal-title' : undefined}
    >
      <div
        className="absolute inset-0 bg-black/60 backdrop-blur-xs"
        onClick={dismissOnBackdrop ? onClose : undefined}
      />
      <div className="relative z-10 w-full max-w-md mx-4 bg-surface-card border border-border-subtle rounded-xl shadow-2xl">
        <div className="flex items-center justify-between px-6 pt-5 pb-4 border-b border-border-subtle">
          {title !== undefined && (
            <h2 id="modal-title" className="font-rajdhani font-semibold text-lg text-ship-primary uppercase tracking-wide">
              {title}
            </h2>
          )}
          <button
            type="button"
            onClick={onClose}
            className="ml-auto text-ship-tertiary hover:text-ship-primary transition-colors focus:outline-hidden focus:ring-2 focus:ring-amber rounded-sm"
            aria-label="Close"
          >
            <X size={18} />
          </button>
        </div>
        <div className="px-6 py-5">{children}</div>
      </div>
    </div>,
    document.body,
  )
}
