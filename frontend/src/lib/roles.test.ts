import { describe, it, expect } from 'vitest'
import { hasMinRole } from './roles'

describe('hasMinRole', () => {
  it('returns false when userRole is undefined', () => {
    expect(hasMinRole(undefined, 'viewer')).toBe(false)
    expect(hasMinRole(undefined, 'operator')).toBe(false)
    expect(hasMinRole(undefined, 'admin')).toBe(false)
  })

  it('viewer meets only viewer', () => {
    expect(hasMinRole('viewer', 'viewer')).toBe(true)
    expect(hasMinRole('viewer', 'operator')).toBe(false)
    expect(hasMinRole('viewer', 'admin')).toBe(false)
  })

  it('operator meets viewer and operator, not admin', () => {
    expect(hasMinRole('operator', 'viewer')).toBe(true)
    expect(hasMinRole('operator', 'operator')).toBe(true)
    expect(hasMinRole('operator', 'admin')).toBe(false)
  })

  it('admin meets every role', () => {
    expect(hasMinRole('admin', 'viewer')).toBe(true)
    expect(hasMinRole('admin', 'operator')).toBe(true)
    expect(hasMinRole('admin', 'admin')).toBe(true)
  })
})
