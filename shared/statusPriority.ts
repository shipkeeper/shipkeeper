import type { ImageInfo, StackStatus } from './types'

// Priority when aggregating multiple images/services into one badge, or when a single
// image could match several states at once (e.g. an untracked image can still be
// cacheStale): error > anchor-lost > local-unresolved > anchor-check > update-available >
// up-to-date > pending-scan, fallback untracked. anchor-lost and local-unresolved share
// the 'stuck' color because no active retry resolves either of them; pending-scan sits
// just above untracked since it resolves itself at the next scan, no retry needed at all.
export const STATUS_PRIORITY: ReadonlyArray<{ status: StackStatus; test: (img: ImageInfo) => boolean }> = [
  { status: 'error', test: img => img.hasError },
  { status: 'anchor-lost', test: img => img.staleRetryExhausted },
  { status: 'local-unresolved', test: img => img.localDigestUnresolved },
  { status: 'anchor-check', test: img => img.cacheStale },
  { status: 'update-available', test: img => img.hasUpdate },
  { status: 'up-to-date', test: img => !img.isUntracked },
  { status: 'pending-scan', test: img => img.pendingFirstScan },
]

export function imageStatus(img: ImageInfo): StackStatus {
  for (const tier of STATUS_PRIORITY) {
    if (tier.test(img)) return tier.status
  }
  return 'untracked'
}

export function computeStatus(images: ImageInfo[]): StackStatus {
  for (const tier of STATUS_PRIORITY) {
    if (images.some(tier.test)) return tier.status
  }
  return 'untracked'
}
