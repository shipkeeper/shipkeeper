import { useTranslation } from 'react-i18next'
import { dateLocale } from '../../lib/format'
import { Anchor } from 'lucide-react'
import type { ScanResult } from '../../../../shared/types'
import { Modal } from '../ui/Modal'

interface ScanResultModalProps {
  isOpen: boolean
  onClose: () => void
  result: ScanResult
}

export function ScanResultModal({ isOpen, onClose, result }: ScanResultModalProps) {
  const { t, i18n } = useTranslation()

  const isFleetAtAnchor = result.updatesFound === 0
  const locale = dateLocale(i18n.language)

  const finishedAt = new Date(result.finishedAt).toLocaleString(locale, {
    day: '2-digit', month: 'short', year: 'numeric',
    hour: '2-digit', minute: '2-digit',
  })

  const stats = [
    { label: t('scan.timestamp'),    value: finishedAt },
    { label: t('scan.stacksScanned'), value: String(result.stacksTotal) },
    { label: t('scan.updatesFound'),  value: String(result.updatesFound) },
    { label: t('scan.errors'),        value: String(result.errors) },
    { label: t('scan.envsOffline'),   value: String(result.envsOffline) },
    ...(result.nextScan !== null
      ? [{ label: t('scan.nextScan'), value: new Date(result.nextScan).toLocaleString(locale, { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) }]
      : []),
  ]

  return (
    <Modal isOpen={isOpen} onClose={onClose} dismissOnBackdrop={false}>
      <div className="flex flex-col items-center gap-5">
        {/* Amber top accent line */}
        <div className={`absolute top-0 left-0 right-0 h-1 rounded-t-xl ${isFleetAtAnchor ? 'bg-amber' : 'bg-amber-dark'}`} />

        <Anchor size={36} className="text-amber mt-2" />

        <div className="text-center">
          <h2 className="font-rajdhani font-bold text-xl uppercase tracking-wide text-ship-primary">
            {isFleetAtAnchor
              ? t('scan.fleetAtAnchor')
              : t('scan.updatesIdentified', { count: result.updatesFound })}
          </h2>
        </div>

        <div className="w-full flex flex-col gap-2">
          {stats.map(({ label, value }) => (
            <div key={label} className="flex justify-between text-sm">
              <span className="text-ship-tertiary font-rajdhani">{label}</span>
              <span className="font-rajdhani font-semibold text-ship-primary">{value}</span>
            </div>
          ))}
        </div>
      </div>
    </Modal>
  )
}
