import type { ImageInfo } from './types'

// ImageInfo de test « à jour » : un seul endroit à compléter quand ImageInfo gagne un champ. Chaque
// fichier de test garde ses propres valeurs par défaut en surcharge. Exclu du build (tsconfig.json).
export function makeImageInfo(overrides: Partial<ImageInfo> = {}): ImageInfo {
  return {
    name: 'nginx:latest',
    cacheKey: 'library/nginx:latest',
    currentTag: 'latest',
    localDigest: 'sha256:aaa',
    remoteDigest: 'sha256:aaa',
    hasUpdate: false,
    semverLatest: null,
    llmSummary: null,
    isUntracked: false,
    rateLimitedUntil: null,
    cacheStale: false,
    hasError: false,
    staleRetryExhausted: false,
    localDigestUnresolved: false,
    pendingFirstScan: false,
    fetchError: null,
    lastValidDataAt: null,
    untrackedReason: null,
    verifiedVia: null,
    ...overrides,
  }
}
