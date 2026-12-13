import { normalizeImageRef } from './imageVersion'

// Hostname/namespace decomposition and registry-origin classification - kept separate
// from imageVersion.ts (repository/tag/digest parsing) and registry.ts (network
// resolution) so the "which registry is this?" decision has exactly one owner.
// Previously duplicated ad hoc in registry.ts and stacks.ts (see the internal notes).

export type ImageOriginKind = 'dockerhub' | 'ghcr' | 'gcr' | 'quay' | 'local' | 'untracked' | 'oci-generic'

// oci-generic garantit hostname: string (jamais null) - un host oci-generic ne peut
// exister que si resolveRegistryHost() en a extrait un (voir classifyImageOrigin), à la
// différence des autres kinds où hostname peut légitimement être absent (image implicite
// Docker Hub, ou dangling/local).
export type RegistryClassification =
  | { kind: Exclude<ImageOriginKind, 'oci-generic'>; hostname: string | null }
  | { kind: 'oci-generic'; hostname: string }

// Single source of truth for host <-> kind - exported so callers needing the inverse
// direction (e.g. registry.ts building an OCI registry-host lookup) derive from this
// instead of hardcoding a second, independently-maintained copy.
export const KNOWN_HOSTS: Record<string, ImageOriginKind> = {
  'docker.io': 'dockerhub',
  'ghcr.io': 'ghcr',
  'gcr.io': 'gcr',
  'quay.io': 'quay',
}

export type ResolvableOriginKind = 'dockerhub' | 'ghcr' | 'gcr' | 'quay' | 'oci-generic'

const RESOLVABLE_ORIGIN_KINDS: ReadonlySet<ImageOriginKind> = new Set(['dockerhub', 'ghcr', 'gcr', 'quay', 'oci-generic'])

// The only kinds getRemoteDigest (registry.ts) can actually resolve against a network
// call - single source of truth so callers deciding "should I even attempt resolution?"
// (e.g. routes/stacks.ts's isUntracked gate) can't drift from what the dispatcher supports.
export function isResolvableOrigin(kind: ImageOriginKind): kind is ResolvableOriginKind {
  return RESOLVABLE_ORIGIN_KINDS.has(kind)
}

// Docker/OCI convention: the first path segment is a registry host only if it contains
// a '.', a ':' (port), or is literally 'localhost' - otherwise it's a Docker Hub
// namespace (e.g. 'myorg/myimage') and the reference is implicit Docker Hub.
export function resolveRegistryHost(rawImageRef: string): string | null {
  const withoutDigest = rawImageRef.split('@')[0]
  const firstSlash = withoutDigest.indexOf('/')
  if (firstSlash === -1) {
    return null
  }

  const firstSegment = withoutDigest.slice(0, firstSlash)
  const looksLikeHost = firstSegment === 'localhost' || firstSegment.includes('.') || firstSegment.includes(':')

  return looksLikeHost ? firstSegment : null
}

// Composes resolveRegistryHost() with the existing pure-digest detection
// (normalizeImageRef) to decide the single ImageOriginKind for a raw image reference.
// Does NOT perform the separate RepoDigests-via-Portainer local confirmation
// (registry.ts: resolveLibraryPrefixFailure / setResolutionStatus) - that flow requires
// a network attempt and stays exactly where it is; this function is pure/synchronous.
export function classifyImageOrigin(rawImageRef: string): RegistryClassification {
  if (normalizeImageRef(rawImageRef).isUntracked) {
    return { kind: 'local', hostname: null }
  }

  const hostname = resolveRegistryHost(rawImageRef)
  if (hostname === null) {
    return { kind: 'dockerhub', hostname: null }
  }

  // Variable locale typée puis branchement explicite sur 'oci-generic' - un retour direct
  // en littéral (`return { kind: KNOWN_HOSTS[...] ?? 'oci-generic', hostname }`) ne
  // type-check pas : TS n'accepte pas un `kind: ImageOriginKind` non-littéral contre une
  // union discriminée (aucune distribution automatique de propriété sur un type non-membre
  // à lui seul). Narrower `kind` d'abord, puis retourner, permet à TS de choisir la bonne
  // branche à chaque `return` sans assertion `!`.
  const kind = KNOWN_HOSTS[hostname.toLowerCase()] ?? 'oci-generic'
  if (kind === 'oci-generic') {
    return { kind, hostname }
  }
  return { kind, hostname }
}
