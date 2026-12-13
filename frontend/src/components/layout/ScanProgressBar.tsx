interface ScanProgressBarProps {
  isScanning: boolean
  hasError: boolean
}

export function ScanProgressBar({ isScanning, hasError }: ScanProgressBarProps) {
  if (hasError) {
    return <div className="absolute inset-x-0 top-0 h-0.5 bg-badge-error-fg" />
  }
  if (isScanning) {
    return (
      <div className="absolute inset-x-0 top-0 h-0.5 bg-linear-to-r from-sky via-amber to-sky bg-size-[200%_100%] animate-[shimmer_1.5s_linear_infinite]" />
    )
  }
  return null
}
