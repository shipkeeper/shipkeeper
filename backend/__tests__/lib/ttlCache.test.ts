import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { TtlCache } from '../../lib/ttlCache'

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('TtlCache - get/set', () => {
  it('set() puis get() dans le TTL → retourne la valeur', () => {
    const cache = new TtlCache<string, number>(1000)
    cache.set('a', 1)

    expect(cache.get('a')).toBe(1)
  })

  it('get() sur une clé jamais définie → undefined', () => {
    const cache = new TtlCache<string, number>(1000)

    expect(cache.get('missing')).toBeUndefined()
  })

  it('get() après expiration du TTL → undefined (entrée traitée comme absente)', () => {
    const cache = new TtlCache<string, number>(1000)
    cache.set('a', 1)

    vi.advanceTimersByTime(1000)

    expect(cache.get('a')).toBeUndefined()
  })

  it('get() juste avant expiration (TTL - 1ms) → encore valide', () => {
    const cache = new TtlCache<string, number>(1000)
    cache.set('a', 1)

    vi.advanceTimersByTime(999)

    expect(cache.get('a')).toBe(1)
  })

  it('set() écrase une valeur existante et relance son propre TTL', () => {
    const cache = new TtlCache<string, number>(1000)
    cache.set('a', 1)

    vi.advanceTimersByTime(999)
    cache.set('a', 2)
    vi.advanceTimersByTime(999)

    expect(cache.get('a')).toBe(2)
  })

  it('une valeur falsy légitime (null) est distinguée d\'une absence (undefined)', () => {
    const cache = new TtlCache<string, string | null>(1000)
    cache.set('a', null)

    expect(cache.get('a')).toBeNull()
    expect(cache.get('a')).not.toBeUndefined()
  })
})

describe('TtlCache - onEvict sur les trois voies', () => {
  it('delete() explicite invoque onEvict avec (key, value)', () => {
    const onEvict = vi.fn()
    const cache = new TtlCache<string, number>(1000, { onEvict })
    cache.set('a', 1)

    cache.delete('a')

    expect(onEvict).toHaveBeenCalledTimes(1)
    expect(onEvict).toHaveBeenCalledWith('a', 1)
    expect(cache.get('a')).toBeUndefined()
  })

  it('delete() sur une clé absente n\'invoque pas onEvict', () => {
    const onEvict = vi.fn()
    const cache = new TtlCache<string, number>(1000, { onEvict })

    cache.delete('missing')

    expect(onEvict).not.toHaveBeenCalled()
  })

  it('expiration détectée en purge paresseuse (get()) invoque onEvict', () => {
    const onEvict = vi.fn()
    const cache = new TtlCache<string, number>(1000, { onEvict })
    cache.set('a', 1)

    vi.advanceTimersByTime(1000)
    cache.get('a')

    expect(onEvict).toHaveBeenCalledTimes(1)
    expect(onEvict).toHaveBeenCalledWith('a', 1)
  })

  it('expiration détectée en purge opportuniste sur set() invoque onEvict pour une AUTRE clé expirée', () => {
    const onEvict = vi.fn()
    const cache = new TtlCache<string, number>(1000, { onEvict })
    cache.set('stale', 1)

    vi.advanceTimersByTime(1000)
    // Écrire une clé différente déclenche le balayage opportuniste des entrées
    // expirées ailleurs dans le cache - reproduit le comportement historique de
    // evictExpiredEntries() dans hostGuard.ts, appelé juste avant chaque set().
    cache.set('fresh', 2)

    expect(onEvict).toHaveBeenCalledTimes(1)
    expect(onEvict).toHaveBeenCalledWith('stale', 1)
    expect(cache.get('fresh')).toBe(2)
  })

  it('reset() invoque onEvict pour CHAQUE entrée restante avant de vider le cache', () => {
    const onEvict = vi.fn()
    const cache = new TtlCache<string, number>(1000, { onEvict })
    cache.set('a', 1)
    cache.set('b', 2)

    cache.reset()

    expect(onEvict).toHaveBeenCalledTimes(2)
    expect(onEvict).toHaveBeenCalledWith('a', 1)
    expect(onEvict).toHaveBeenCalledWith('b', 2)
  })

  it('reset() sur un cache vide n\'invoque jamais onEvict', () => {
    const onEvict = vi.fn()
    const cache = new TtlCache<string, number>(1000, { onEvict })

    cache.reset()

    expect(onEvict).not.toHaveBeenCalled()
  })

  it('onEvict absent (non fourni) → aucune des trois voies ne lève', () => {
    const cache = new TtlCache<string, number>(1000)
    cache.set('a', 1)
    cache.set('b', 2)

    expect(() => cache.delete('a')).not.toThrow()
    vi.advanceTimersByTime(1000)
    expect(() => cache.get('b')).not.toThrow()
    expect(() => cache.reset()).not.toThrow()
  })
})

describe('TtlCache - absence de fuite après reset()', () => {
  it('reset() vide entièrement le cache - plus aucune clé lisible ensuite', () => {
    const cache = new TtlCache<string, number>(1000)
    cache.set('a', 1)
    cache.set('b', 2)

    cache.reset()

    expect(cache.get('a')).toBeUndefined()
    expect(cache.get('b')).toBeUndefined()
  })

  it('après reset(), une nouvelle valeur peut être écrite sur une clé précédemment évincée', () => {
    const cache = new TtlCache<string, number>(1000)
    cache.set('a', 1)
    cache.reset()
    cache.set('a', 99)

    expect(cache.get('a')).toBe(99)
  })
})
