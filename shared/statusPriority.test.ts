import { describe, expect, it } from 'vitest'
import { STATUS_PRIORITY, computeStatus, imageStatus } from './statusPriority'
import type { ImageInfo } from './types'
import { makeImageInfo } from './imageInfo.fixture'

function makeImage(overrides: Partial<ImageInfo> = {}): ImageInfo {
  return makeImageInfo({ cacheKey: 'nginx:latest', localDigest: 'sha256:local', remoteDigest: 'sha256:remote', ...overrides })
}

describe('STATUS_PRIORITY', () => {
  it('has the 7 tiers in the documented priority order', () => {
    expect(STATUS_PRIORITY.map(tier => tier.status)).toEqual([
      'error',
      'anchor-lost',
      'local-unresolved',
      'anchor-check',
      'update-available',
      'up-to-date',
      'pending-scan',
    ])
  })
})

describe('imageStatus', () => {
  it('returns error when hasError is true', () => {
    expect(imageStatus(makeImage({ hasError: true }))).toBe('error')
  })

  it('returns anchor-lost when staleRetryExhausted is true', () => {
    expect(imageStatus(makeImage({ staleRetryExhausted: true }))).toBe('anchor-lost')
  })

  it('returns local-unresolved when localDigestUnresolved is true', () => {
    expect(imageStatus(makeImage({ localDigestUnresolved: true }))).toBe('local-unresolved')
  })

  it('returns anchor-check when cacheStale is true', () => {
    expect(imageStatus(makeImage({ cacheStale: true }))).toBe('anchor-check')
  })

  it('returns update-available when hasUpdate is true', () => {
    expect(imageStatus(makeImage({ hasUpdate: true }))).toBe('update-available')
  })

  it('returns up-to-date when tracked and no higher-priority flag is set', () => {
    expect(imageStatus(makeImage({ isUntracked: false }))).toBe('up-to-date')
  })

  it('returns pending-scan when untracked but awaiting first scan', () => {
    expect(imageStatus(makeImage({ isUntracked: true, pendingFirstScan: true }))).toBe('pending-scan')
  })

  it('falls back to untracked when nothing else matches', () => {
    expect(imageStatus(makeImage({ isUntracked: true, pendingFirstScan: false }))).toBe('untracked')
  })

  it('respects priority order when multiple flags are set on one image', () => {
    expect(
      imageStatus(makeImage({ hasError: true, hasUpdate: true, cacheStale: true }))
    ).toBe('error')
  })
})

describe('computeStatus', () => {
  it('returns untracked for an empty image list', () => {
    expect(computeStatus([])).toBe('untracked')
  })

  it('aggregates by highest priority across images: one error beats one up-to-date', () => {
    const images = [makeImage({ hasError: true }), makeImage({ isUntracked: false })]
    expect(computeStatus(images)).toBe('error')
  })

  it('aggregates by highest priority across images: anchor-lost beats update-available', () => {
    const images = [makeImage({ staleRetryExhausted: true }), makeImage({ hasUpdate: true })]
    expect(computeStatus(images)).toBe('anchor-lost')
  })

  it('returns up-to-date when every image is tracked and healthy', () => {
    const images = [makeImage({ isUntracked: false }), makeImage({ isUntracked: false })]
    expect(computeStatus(images)).toBe('up-to-date')
  })

  it('returns untracked when every image is untracked with no pending scan', () => {
    const images = [makeImage({ isUntracked: true }), makeImage({ isUntracked: true })]
    expect(computeStatus(images)).toBe('untracked')
  })
})
