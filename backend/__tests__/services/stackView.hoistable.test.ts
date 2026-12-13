import { describe, it, expect, vi } from 'vitest'
import type { ImageInfo, Stack } from '../../../shared/types'
import { makeImageInfo } from '../../../shared/imageInfo.fixture'

vi.mock('../../config/env', () => ({
  env: { SHIPKEEPER_STACK_NAME: 'shipkeeper', excludedStacks: [] },
}))
vi.mock('../../logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn(), debug: vi.fn() },
}))
vi.mock('../../db/client', () => ({ db: {}, getPreference: vi.fn() }))
vi.mock('../../services/registry', () => ({ getRemoteDigest: vi.fn() }))
vi.mock('../../services/composeResolver', () => ({ resolveEffectiveImageRef: vi.fn() }))
vi.mock('../../services/deployQueue', () => ({ getActiveDeployStackIds: vi.fn() }))

import { countHoistable, hoistBlockerFor, isHoistable } from '../../services/stackView'

function image(overrides: Partial<ImageInfo> = {}): ImageInfo {
  return makeImageInfo({
    name: 'postgres:17', cacheKey: 'library/postgres:17', currentTag: '17', localDigest: 'sha256:local', remoteDigest: 'sha256:local', ...overrides,
  })
}

const UPDATE = image({ remoteDigest: 'sha256:remote', hasUpdate: true })

describe('hoistBlockerFor', () => {
  const NORMAL = { isManaged: true, isExcluded: false, gitManaged: false, deploying: false }

  it('stack normale → aucun blocage', () => {
    expect(hoistBlockerFor(NORMAL)).toBeNull()
  })

  it.each([
    { title: 'non gérée par Portainer', stack: { ...NORMAL, isManaged: false }, blocker: 'unmanaged' },
    { title: 'exclue (EXCLUDED_STACKS)', stack: { ...NORMAL, isExcluded: true }, blocker: 'excluded' },
    { title: 'déployée depuis Git', stack: { ...NORMAL, gitManaged: true }, blocker: 'git-managed' },
    { title: 'hissage déjà en cours', stack: { ...NORMAL, deploying: true }, blocker: 'deploying' },
  ])('$title → $blocker', ({ stack, blocker }) => {
    expect(hoistBlockerFor(stack)).toBe(blocker)
  })
})

describe('isHoistable - calculé service par service', () => {
  it('un service en mise à jour, aucun blocage → hissable', () => {
    expect(isHoistable({ images: [UPDATE], hoistBlocker: null })).toBe(true)
  })

  it('aucun service en mise à jour → non hissable', () => {
    expect(isHoistable({ images: [image()], hoistBlocker: null })).toBe(false)
  })

  it('un blocage structurel l\'emporte sur la mise à jour', () => {
    expect(isHoistable({ images: [UPDATE], hoistBlocker: 'git-managed' })).toBe(false)
  })

  // Diagnostic 2026-11-02 : le statut agrégé (error > … > update-available) masquait la mise à
  // jour d'un autre service et grisait HISSER.
  it.each([
    { title: 'error', other: image({ hasError: true, remoteDigest: null }) },
    { title: 'anchor-lost', other: image({ cacheStale: true, staleRetryExhausted: true }) },
    { title: 'local-unresolved', other: image({ localDigestUnresolved: true, isUntracked: true, localDigest: null }) },
    { title: 'anchor-check', other: image({ cacheStale: true }) },
    { title: 'untracked', other: image({ isUntracked: true, remoteDigest: null }) },
    { title: 'absente du registre ou privée', other: image({ isUntracked: true, remoteDigest: null, untrackedReason: 'absent' }) },
  ])('un service en $title et un autre en mise à jour → hissable', ({ other }) => {
    expect(isHoistable({ images: [other, UPDATE], hoistBlocker: null })).toBe(true)
  })
})

describe('countHoistable', () => {
  function stackWith(hoistable: boolean, imagesWithUpdate: number): Stack {
    const images = [
      { hasUpdate: false },
      ...Array.from({ length: imagesWithUpdate }, () => ({ hasUpdate: true })),
    ] as ImageInfo[]
    return { hoistable, images } as Stack
  }

  it('stacks et images suivent la même règle', () => {
    const counts = countHoistable([stackWith(true, 2), stackWith(false, 5), stackWith(true, 1)])

    expect(counts).toEqual({ stacksToHoist: 2, imagesToUpdate: 3 })
  })

  it('aucune stack hissable → 0 et 0', () => {
    expect(countHoistable([stackWith(false, 4)])).toEqual({ stacksToHoist: 0, imagesToUpdate: 0 })
  })
})
