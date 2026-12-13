import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'

interface ConfirmActionModalProps {
  title: string
  body: ReactNode
  onConfirm: () => void
  onCancel: () => void
  pending: boolean
  confirmLabel?: string
  cancelLabel?: string
}

export function ConfirmActionModal({
  title,
  body,
  onConfirm,
  onCancel,
  pending,
  confirmLabel,
  cancelLabel,
}: ConfirmActionModalProps) {
  const { t } = useTranslation()
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-surface-deep/80">
      <div className="w-full max-w-sm rounded-lg border border-border-subtle bg-surface-primary p-6 shadow-xl">
        <h2 className="mb-2 text-lg font-semibold text-ship-primary">{title}</h2>
        <div className="mb-4 text-sm text-ship-secondary">{body}</div>
        <div className="flex justify-end gap-3">
          <button type="button" onClick={onCancel}
            className="rounded-sm px-4 py-2 text-sm text-ship-secondary hover:text-ship-primary transition-colors">
            {cancelLabel ?? t('actions.cancel')}
          </button>
          <button type="button" onClick={onConfirm} disabled={pending}
            className="rounded bg-amber px-4 py-2 text-sm font-semibold text-surface-deep
              hover:bg-amber-dark disabled:opacity-50 transition-colors">
            {confirmLabel ?? t('actions.confirm')}
          </button>
        </div>
      </div>
    </div>
  )
}
