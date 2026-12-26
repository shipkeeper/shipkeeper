import semver from 'semver'

export interface ParsedImageRef {
  repository: string
  tag: string
  digest: string | null
  isUntracked: boolean
  // True only for a single-word image (no '/') that got the implicit
  // 'library/' namespace applied - never true for a pure digest or for a
  // namespaced/registry-hosted image. Used to scope the local-image
  // confirmation flow (registry.ts) to exactly the images that can be
  // ambiguous between "official Docker Hub image" and "locally-built image
  // sharing the same single-word shape".
  isSingleWordLibraryPrefixed: boolean
}

export interface TagAnalysis {
  mode: 'digest' | 'semver'
  normalized: string | null
  variant: string | null
}

const DIGEST_ONLY_TAGS = new Set([
  'latest', 'stable', 'main', 'edge', 'lts', 'nightly', 'current',
  'release', 'production', 'dev', 'develop', 'master', 'slim',
])

// A pure digest reference (no repository, no tag) - Portainer sometimes reports
// the `Image` field this way. It cannot be resolved against any registry.
const PURE_DIGEST_PATTERN = /^sha256:[a-f0-9]{64}$/

// Pure parser, no side effect: called for every container on every dashboard refresh, by the scan and by
// the background recheck. The "pure digest, treated as untracked" outcome is logged at debug level by the
// caller that decides it (resolveEffectiveImageRef, composeResolver.ts).
export function normalizeImageRef(image: string): ParsedImageRef {
  if (PURE_DIGEST_PATTERN.test(image)) {
    return { repository: image, tag: '', digest: image, isUntracked: true, isSingleWordLibraryPrefixed: false }
  }

  let rest = image
  let digest: string | null = null

  const digestIdx = rest.indexOf('@')
  if (digestIdx !== -1) {
    digest = rest.slice(digestIdx + 1)
    rest = rest.slice(0, digestIdx)
  }

  let repository: string
  let tag: string

  const tagIdx = rest.lastIndexOf(':')
  const slashIdx = rest.indexOf('/')

  if (tagIdx !== -1 && tagIdx > slashIdx) {
    repository = rest.slice(0, tagIdx)
    tag = rest.slice(tagIdx + 1)
  } else {
    repository = rest
    tag = 'latest'
  }

  // Add implicit 'library/' namespace for official Docker Hub images - the right key for nginx,
  // redis, postgres... and for a locally built single-word image (readur) too: Docker Hub answers
  // not-found/access-denied for library/readur: registry.ts records it 'absent', or 'local' when
  // RepoDigests is empty.
  // Known limit, deliberately not handled: a local build reusing an official name AND an existing
  // tag (e.g. a home-made redis:7) is indistinguishable by name - Docker Hub answers for the
  // official image, and the comparison runs against it (false "update available"). Pushing the
  // image to a registry, or naming it under a namespace (me/redis:7), avoids the ambiguity.
  const isSingleWordLibraryPrefixed = !repository.includes('/')
  if (isSingleWordLibraryPrefixed) {
    repository = `library/${repository}`
  }

  return { repository, tag, digest, isUntracked: false, isSingleWordLibraryPrefixed }
}

// Extraction mécanique pure - reproduit exactement `${ref.repository}:${ref.tag}`, jusque-là
// recalculé indépendamment à 7 endroits (registry.ts, stacks.ts x2, deployQueue.ts,
// staleRecheck.ts, scanner.ts x2). Ne touche PAS à la fragmentation de cache
// (docker.io/foo/bar vs foo/bar, casse mixte) - hors périmètre, voir
// notes internes (entrée du 23 juillet 2026).
export function cacheKeyFor(ref: ParsedImageRef): string {
  return `${ref.repository}:${ref.tag}`
}

export function analyzeTag(tag: string): TagAnalysis {
  if (DIGEST_ONLY_TAGS.has(tag.toLowerCase()) || !/\d/.test(tag)) {
    return { mode: 'digest', normalized: null, variant: null }
  }

  // Strip leading 'v'
  const stripped = tag.startsWith('v') ? tag.slice(1) : tag

  // Extract variant suffix (e.g. '-alpine', '-bookworm')
  const variantMatch = /^([\d.]+)-([a-zA-Z].*)$/.exec(stripped)
  let versionPart = stripped
  let variant: string | null = null

  if (variantMatch) {
    versionPart = variantMatch[1]
    variant = variantMatch[2]
  }

  const coerced = semver.coerce(versionPart)
  if (!coerced) {
    return { mode: 'digest', normalized: null, variant: null }
  }

  return { mode: 'semver', normalized: coerced.version, variant }
}

export function compareDigests(local: string | null, remote: string | null): boolean {
  if (!local || !remote) return false
  return local !== remote
}

export function extractSemverLatest(tags: string[], currentTag: string): string | null {
  const currentAnalysis = analyzeTag(currentTag)
  if (currentAnalysis.mode !== 'semver') return null

  const currentVariant = currentAnalysis.variant

  let best: semver.SemVer | null = null

  for (const tag of tags) {
    const analysis = analyzeTag(tag)
    if (analysis.mode !== 'semver') continue
    if (analysis.variant !== currentVariant) continue
    if (!analysis.normalized) continue

    const parsed = semver.parse(analysis.normalized)
    if (!parsed) continue

    if (!best || semver.gt(parsed, best)) {
      best = parsed
    }
  }

  return best ? best.version : null
}
