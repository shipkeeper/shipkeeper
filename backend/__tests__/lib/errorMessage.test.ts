import { describe, it, expect } from 'vitest'
import { errorMessage } from '../../lib/errorMessage'

describe('errorMessage', () => {
  it('Error : son message', () => {
    expect(errorMessage(new TypeError('fetch failed'))).toBe('fetch failed')
  })

  it('chaîne rejetée : la chaîne', () => {
    expect(errorMessage('refused')).toBe('refused')
  })

  it.each([null, undefined, 42, { secret: 'canari-objet' }])('autre valeur (%s) : son type seulement, jamais son contenu', value => {
    const message = errorMessage(value)
    expect(message).toBe(`Non-Error value thrown (${typeof value})`)
    expect(message).not.toContain('canari')
  })
})
