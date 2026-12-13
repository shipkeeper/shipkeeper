import type { FetchFailure } from '../../shared/types'

// Échec enregistré sur une ligne de image_digest_cache, s'il y en a un : seule lecture de
// registry_error / last_fetch_error, partagée par getRemoteDigest (registry.ts) et par stackView.ts
// (lignes dont la comparaison n'interroge pas le registre, repli D2/D4).
export function cachedFailure(row: {
  resolution_status: string | null
  registry_error_reason: 'redirect-refused' | null
  last_fetch_error: 'failed' | 'rate_limited' | null
}): FetchFailure | null {
  if (row.resolution_status === 'registry_error') return row.registry_error_reason ?? 'registry'
  if (row.last_fetch_error === 'rate_limited') return 'rate-limited'
  if (row.last_fetch_error === 'failed') return 'failed'
  return null
}
