import { describe, it, expect, vi, afterEach } from 'vitest'
import { safeRandomUUID } from './uuid'

const UUID_V4_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

describe('safeRandomUUID', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('uses crypto.randomUUID when available', () => {
    const spy = vi.spyOn(crypto, 'randomUUID')
    const id = safeRandomUUID()
    expect(spy).toHaveBeenCalledTimes(1)
    expect(id).toMatch(UUID_V4_PATTERN)
  })

  it('falls back to crypto.getRandomValues when crypto.randomUUID is undefined (insecure context)', () => {
    vi.stubGlobal('crypto', {
      randomUUID: undefined,
      getRandomValues: crypto.getRandomValues.bind(crypto),
    })
    const id = safeRandomUUID()
    expect(id).toMatch(UUID_V4_PATTERN)
  })
})
