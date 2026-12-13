interface TtlCacheEntry<V> {
  value: V
  cachedAt: number
}

export interface TtlCacheOptions<K, V> {
  onEvict?: (key: K, value: V) => void
}

// No has()/size() - no call site needs them (see hostGuard.ts/composeResolver.ts
// migration). Add only once a real usage appears.
export class TtlCache<K, V> {
  private readonly store = new Map<K, TtlCacheEntry<V>>()

  constructor(
    private readonly ttlMs: number,
    private readonly options: TtlCacheOptions<K, V> = {}
  ) {}

  // Lazily evicts only the requested key if stale - O(1), safe to call on every
  // read. The full-map sweep for keys nobody re-reads happens opportunistically
  // in set() instead (see below), matching where hostGuard.ts already triggered it.
  get(key: K): V | undefined {
    const entry = this.store.get(key)
    if (!entry) return undefined

    if (Date.now() - entry.cachedAt >= this.ttlMs) {
      this.store.delete(key)
      this.options.onEvict?.(key, entry.value)
      return undefined
    }

    return entry.value
  }

  set(key: K, value: V): void {
    this.evictExpired()
    this.store.set(key, { value, cachedAt: Date.now() })
  }

  delete(key: K): void {
    const entry = this.store.get(key)
    if (!entry) return

    this.store.delete(key)
    this.options.onEvict?.(key, entry.value)
  }

  reset(): void {
    for (const [key, entry] of this.store) {
      this.options.onEvict?.(key, entry.value)
    }
    this.store.clear()
  }

  private evictExpired(): void {
    const now = Date.now()
    for (const [key, entry] of this.store) {
      if (now - entry.cachedAt >= this.ttlMs) {
        this.store.delete(key)
        this.options.onEvict?.(key, entry.value)
      }
    }
  }
}
