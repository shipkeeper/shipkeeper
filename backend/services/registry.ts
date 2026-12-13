import { sql } from 'kysely'
import { env } from '../config/env'
import { logger } from '../logger'
import { errorRef } from '../errors/catalog'
import { db } from '../db/client'
import { cacheKeyFor, normalizeImageRef } from './imageVersion'
import { isDigestPinnedRef } from '../../shared/imageTag'
import { classifyImageOrigin, isResolvableOrigin, KNOWN_HOSTS, type ImageOriginKind } from './imageOrigin'
import { getImageInspection } from './portainer'
import { cachedFailure } from '../lib/fetchFailure'
import type { FetchFailure, UntrackedReason } from '../../shared/types'
import {
  getOciManifestDigest,
  type OciDigestResult,
  type OciErrorKind,
  type OciKnownDigests,
  type OciRateLimitHints,
  type OciRegistryHost,
  type OciTargetPlatform,
} from './registryClients/ociClient'
import { resolveAndValidateHost, buildPinnedDispatcher, asValidatedHost } from './registryClients/hostGuard'

export interface DigestResult {
  digest: string | null
  // config.digest of the same platform-specific manifest - see OciDigestResult's comment
  // (ociClient.ts) for why this is content-addressable and safe to compare across hosts
  // regardless of registry. D1: always populated on a successful OCI resolution.
  configDigest: string | null
  checkedAt: string
  fromCache: boolean
  // The comparison could not be made against a fresh registry answer: network/HTTP failure,
  // rate limit (429, cooldown active or just hit), or a deterministic registry_error - distinct
  // from an image being untracked (no attempt made). digest/configDigest may then still carry
  // the last known values (rate-limit fallback, cached failure).
  fetchFailed: boolean
  // "No registry tracks this image" verdict reached by this call - 'absent' (repository/tag absent,
  // or private without valid credentials) or 'local' (confirmed locally built). "Non surveillée"
  // with its reason (ImageInfo.untrackedReason); fetchFailed is false.
  verdict?: RegistryVerdict
  // Why fetchFailed is true (absent when it is false) - shown with the status. A transient failure
  // ('failed', 'rate-limited') still carrying a last known digest is not shown "Erreur" (stackView.ts).
  failure?: FetchFailure
}

export type { FetchFailure }

// The registry's own verdicts - 'unmanaged' is stackView.ts's, never a registry answer.
type RegistryVerdict = Exclude<UntrackedReason, 'unmanaged'>

export interface TargetPlatform {
  architecture: string
  os: string
}

export const CACHE_TTL_MS = 60 * 60 * 1000 // 1 hour
const MINUTE_MS = 60 * 1000
const HOUR_MS = 60 * MINUTE_MS

// How long to wait after a 429 (rate_limited_until), from what the 429 itself said:
// - Retry-After, any registry: the registry's own answer, bounded to [1 min; 6 h];
// - else Docker Hub (relays included): the w= window of ratelimit-limit, bounded to [1 h; 6 h] - the
//   documented window is 6 h, the header measured 2026-11-08 said 100;w=3600 - and 6 h without it;
// - else GHCR/GCR/Quay/generic: one cache TTL (1 h) - no quota window published.
function rateLimitCooldownMs(hints: OciRateLimitHints | undefined, dockerHub: boolean): number {
  const clamp = (ms: number, min: number, max: number) => Math.min(max, Math.max(min, ms))
  if (hints?.retryAfterMs != null) return clamp(hints.retryAfterMs, MINUTE_MS, 6 * HOUR_MS)
  if (!dockerHub) return CACHE_TTL_MS
  return hints?.windowMs != null ? clamp(hints.windowMs, HOUR_MS, 6 * HOUR_MS) : 6 * HOUR_MS
}
// 'absent' verdict lifetime: confirmed once, then not asked again at every scan. Re-checked after
// this delay (image published since) or after a restart - the only way DOCKERHUB_USERNAME/TOKEN can
// change, which can turn "private" into readable.
const ABSENT_RECHECK_MS = 7 * 24 * 60 * 60 * 1000
const PROCESS_STARTED_AT = Date.now()

function isAbsentVerdictCurrent(checkedAt: string | null): checkedAt is string {
  if (checkedAt === null) return false
  const at = new Date(checkedAt).getTime()
  return at >= PROCESS_STARTED_AT && Date.now() - at < ABSENT_RECHECK_MS
}

function verdictResult(verdict: RegistryVerdict, checkedAt: string, fromCache: boolean): DigestResult {
  return { digest: null, configDigest: null, checkedAt, fromCache, fetchFailed: false, verdict }
}

function failedResult(failure: FetchFailure): DigestResult {
  return { digest: null, configDigest: null, checkedAt: new Date().toISOString(), fromCache: false, fetchFailed: true, failure }
}

async function getCacheRow(imageName: string, environmentId: number) {
  const row = await db
    .selectFrom('image_digest_cache')
    .select(['remote_digest', 'remote_config_digest', 'remote_tag_digest', 'checked_at', 'cache_stale', 'resolution_status', 'registry_error_reason', 'rate_limited_until', 'last_fetch_error'])
    .where('image_name', '=', imageName)
    .where('environment_id', '=', environmentId)
    .executeTakeFirst()

  return row ?? null
}

// HEAD first (ociClient.ts): the digests of the last full resolution, compared by HEAD - only when
// the tag digest was kept with them (setCachedDigest). A null remote_digest beside a tag digest is
// not that resolution anymore (a verdict's comparison row, digestCache.ts, writes its nulls): GET.
function knownDigestsOf(cacheRow: Awaited<ReturnType<typeof getCacheRow>>): OciKnownDigests | undefined {
  if (!cacheRow?.remote_tag_digest || cacheRow.remote_digest === null) return undefined
  return { tagDigest: cacheRow.remote_tag_digest, digest: cacheRow.remote_digest, configDigest: cacheRow.remote_config_digest }
}

// Every registry, Docker Hub and GHCR/GCR/Quay alike, whether the 429 is hit now or the cooldown is
// still running: the last known digests keep feeding the comparison (stackView.ts keeps the
// computed status when there is one), flagged rate-limited.
function rateLimitedResult(cacheRow: Awaited<ReturnType<typeof getCacheRow>>): DigestResult {
  return {
    digest: cacheRow?.remote_digest ?? null,
    configDigest: cacheRow?.remote_config_digest ?? null,
    checkedAt: cacheRow?.checked_at ?? new Date().toISOString(),
    fromCache: cacheRow !== null,
    fetchFailed: true,
    failure: 'rate-limited',
  }
}

// Narrow, single-field read for callers that only need to know whether an image is
// permanently confirmed local (staleRecheck.ts, deployQueue.ts) - avoids re-implementing
// the same image_digest_cache lookup inline at each call site.
export async function getResolutionStatus(imageName: string, environmentId: number): Promise<'local' | null> {
  const row = await db
    .selectFrom('image_digest_cache')
    .select(['resolution_status'])
    .where('image_name', '=', imageName)
    .where('environment_id', '=', environmentId)
    .executeTakeFirst()

  return row?.resolution_status === 'local' ? 'local' : null
}

// setCachedDigest, persistRateLimit, persistFetchFailure and setResolutionStatus below resemble
// each other closely enough that a future "cleanup" refactor might try to merge them - don't.
// Their onConflict.doUpdateSet touch different fields: persistRateLimit NEVER resets cache_stale
// or checked_at, unlike setCachedDigest and setResolutionStatus. A naive merge would break
// that difference silently. See /simplify from 2026-07-13 for the full analysis.
async function setCachedDigest(
  imageName: string,
  environmentId: number,
  digest: string | null,
  configDigest: string | null,
  tagDigest: string | null,
  registryKind: ImageOriginKind
): Promise<void> {
  const now = new Date().toISOString()

  await db
    .insertInto('image_digest_cache')
    .values({
      image_name: imageName,
      environment_id: environmentId,
      remote_digest: digest,
      remote_config_digest: configDigest,
      remote_tag_digest: tagDigest,
      checked_at: now,
      cache_stale: 0,
      rate_limited_until: null,
      stale_retry_count: 0,
      resolved_registry: registryKind,
      last_fetch_error: null,
      remote_checked_at: now,
    })
    .onConflict(oc =>
      oc.columns(['image_name', 'environment_id']).doUpdateSet({
        remote_digest: digest,
        remote_config_digest: configDigest,
        remote_tag_digest: tagDigest,
        checked_at: now,
        cache_stale: 0,
        rate_limited_until: null,
        resolved_registry: registryKind,
        last_fetch_error: null,
        fetch_failure_count: 0,
        remote_checked_at: now,
        registry_error_reason: null,
        // A valid answer supersedes this module's own verdicts on the registry: 'absent' (image
        // published, or made readable, since) and 'registry_error' (credentials fixed, redirect gone) -
        // left in place, the cached read kept showing "Erreur" after the success. Other verdicts are
        // owned by their own writers.
        resolution_status: sql<'absent' | 'registry_error' | null>`CASE WHEN resolution_status IN ('absent', 'registry_error') THEN NULL ELSE resolution_status END`,
      })
    )
    .execute()
}

// Any registry, cooldown from rateLimitCooldownMs.
// remote_digest/remote_config_digest are left as they were: the last known answer keeps feeding
// the comparison, flagged as failed until the next success.
async function persistRateLimit(imageName: string, environmentId: number, cooldownMs: number): Promise<string> {
  const rateLimitedUntil = new Date(Date.now() + cooldownMs).toISOString()

  await db
    .insertInto('image_digest_cache')
    .values({
      image_name: imageName,
      environment_id: environmentId,
      rate_limited_until: rateLimitedUntil,
      cache_stale: 0,
      stale_retry_count: 0,
      last_fetch_error: 'rate_limited',
    })
    .onConflict(oc =>
      oc.columns(['image_name', 'environment_id']).doUpdateSet({
        rate_limited_until: rateLimitedUntil,
        last_fetch_error: 'rate_limited',
      })
    )
    .execute()

  return rateLimitedUntil
}

// Transient failure (network, 5xx, unconfirmable anomaly): flagged for every reader ("Erreur" without
// a last known digest, stackView.ts), retried by staleRecheck.ts with a growing delay
// (fetch_failure_count) and at the next scan (getRemoteDigest's retryFailures). checked_at is moved
// forward so a dashboard refresh within CACHE_TTL_MS doesn't hit the failing registry again - it is
// also the base of the retry delay; remote digests are left as they were, like persistRateLimit.
async function persistFetchFailure(imageName: string, environmentId: number): Promise<void> {
  const now = new Date().toISOString()

  await db
    .insertInto('image_digest_cache')
    .values({
      image_name: imageName,
      environment_id: environmentId,
      checked_at: now,
      cache_stale: 0,
      stale_retry_count: 0,
      last_fetch_error: 'failed',
      fetch_failure_count: 1,
    })
    .onConflict(oc =>
      oc.columns(['image_name', 'environment_id']).doUpdateSet(eb => ({
        checked_at: now,
        last_fetch_error: 'failed',
        fetch_failure_count: eb('image_digest_cache.fetch_failure_count', '+', 1),
      }))
    )
    .execute()
}

export async function setResolutionStatus(
  imageName: string,
  environmentId: number,
  status: 'local' | 'unresolved' | 'registry_error' | 'untracked' | 'absent',
  registryKind: ImageOriginKind,
  // Only with 'registry_error', when the cause is not the usual access refusal - see migration 0023.
  registryErrorReason: 'redirect-refused' | null = null
): Promise<void> {
  const now = new Date().toISOString()

  await db
    .insertInto('image_digest_cache')
    .values({
      image_name: imageName,
      environment_id: environmentId,
      resolution_status: status,
      checked_at: now,
      cache_stale: 0,
      rate_limited_until: null,
      stale_retry_count: 0,
      resolved_registry: registryKind,
      registry_error_reason: registryErrorReason,
    })
    .onConflict(oc =>
      oc.columns(['image_name', 'environment_id']).doUpdateSet({
        resolution_status: status,
        checked_at: now,
        resolved_registry: registryKind,
        // A verdict supersedes a transient failure recorded earlier (an 'absent' row left flagged
        // 'failed' would otherwise still read as "Erreur" - shipkeeper:test, host-a).
        last_fetch_error: null,
        fetch_failure_count: 0,
        rate_limited_until: null,
        registry_error_reason: registryErrorReason,
      })
    )
    .execute()
}

// The two functions below are written only by routes/stacks.ts's config-digest fallback
// (D2/D4, see the internal notes) - deliberately kept here rather than inline in
// the route so this write shares one home with setCachedDigest/setResolutionStatus above,
// instead of a third hand-rolled insertInto/onConflict pair living in a read-path file.

// Persists that this comparison used the ImageID/remote_config_digest fallback (hosts
// without ImageManifestDescriptor, e.g. host-c). clearsStaleGuard also nulls out a
// 'local_digest_unavailable' left by a previous pass - that guard is a diagnostic marker,
// not meant to survive past the moment this fallback starts succeeding (found stuck in
// that exact contradictory state during live verification). Never touches any other
// resolution_status value ('unresolved'/'local'/'registry_error' are owned by
// scanner.ts/registry.ts itself for unrelated reasons) - callers must only pass
// clearsStaleGuard: true when the cached row's resolution_status is exactly
// 'local_digest_unavailable'.
export async function setLocalDigestSourceConfig(
  imageName: string,
  environmentId: number,
  clearsStaleGuard: boolean
): Promise<void> {
  await db
    .insertInto('image_digest_cache')
    .values({
      image_name: imageName,
      environment_id: environmentId,
      cache_stale: 0,
      stale_retry_count: 0,
      local_digest_source: 'config',
      resolution_status: null,
    })
    .onConflict(oc =>
      oc.columns(['image_name', 'environment_id']).doUpdateSet(
        clearsStaleGuard
          ? { local_digest_source: 'config', resolution_status: null }
          : { local_digest_source: 'config' }
      )
    )
    .execute()
}

// D4 last-resort guard: origin is resolvable but neither ImageManifestDescriptor nor a
// cached remote_config_digest exists yet to compare against. staleRecheck.ts short-
// circuits on this status without touching cache_stale/stale_retry_count - see its own
// comment for why those two fields stay owned by scanner.ts/deployQueue.ts, not this write.
export async function setLocalDigestUnavailable(imageName: string, environmentId: number): Promise<void> {
  await db
    .insertInto('image_digest_cache')
    .values({
      image_name: imageName,
      environment_id: environmentId,
      cache_stale: 0,
      stale_retry_count: 0,
      resolution_status: 'local_digest_unavailable',
    })
    .onConflict(oc =>
      oc.columns(['image_name', 'environment_id']).doUpdateSet({ resolution_status: 'local_digest_unavailable' })
    )
    .execute()
}

// Called when Docker Hub answers library/{image} with not-found/access-denied for a
// single-word image - "official image absent or private" vs. "locally-built image that happens
// to be single-word". The registry's answer alone settles that it is not trackable ('absent');
// Portainer's RepoDigests only refines it to 'local' when empty (never pulled - readur on host-c,
// overlay2). A non-empty RepoDigests proves nothing: on a host with the containerd image store a
// `docker load`-ed image carries its own digest there (shipkeeper@sha256:… for shipkeeper:test on
// host-a), which used to turn this answer into a 'failed' "Erreur".
async function resolveLibraryPrefixFailure(
  cacheKey: string,
  environmentId: number,
  imageId: string,
  reason: OciErrorKind
): Promise<DigestResult> {
  const inspection = await getImageInspection(environmentId, imageId)

  if (inspection !== null && inspection.repoDigests.length === 0) {
    await setResolutionStatus(cacheKey, environmentId, 'local', 'dockerhub')
    logger.info(
      { image: cacheKey, reason },
      'Image confirmed local (no RepoDigests) - will not retry Docker Hub for this image'
    )
    return verdictResult('local', new Date().toISOString(), false)
  }

  await setResolutionStatus(cacheKey, environmentId, 'absent', 'dockerhub')
  logger.info(
    { image: cacheKey, reason, repoDigests: inspection?.repoDigests ?? null },
    'Image absent from Docker Hub or private - untracked until re-checked'
  )
  return verdictResult('absent', new Date().toISOString(), false)
}

export async function getRemoteDigest(params: {
  image: string
  environmentId: number
  imageId: string
  platform?: TargetPlatform
  forceRefresh?: boolean
  // Scanner only: a row flagged 'failed' is fetched again instead of served from cache - "retried
  // at the next scan" - while dashboard reads keep serving the cached failure.
  retryFailures?: boolean
}): Promise<DigestResult> {
  const { image, environmentId, imageId, platform, forceRefresh = false, retryFailures = false } = params
  const ref = normalizeImageRef(image)
  const origin = classifyImageOrigin(image)

  // 'local' (dangling/pure-digest) and 'untracked' (unrecognized explicit host) can never
  // be resolved against any registry - skip without a network attempt or DB touch. Same for an
  // image pinned by digest (T5): never compared, whoever asks.
  if (!isResolvableOrigin(origin.kind) || isDigestPinnedRef(image)) {
    return { digest: null, configDigest: null, checkedAt: new Date().toISOString(), fromCache: false, fetchFailed: false }
  }

  const cacheKey = cacheKeyFor(ref)
  const cacheRow = await getCacheRow(cacheKey, environmentId)

  if (cacheRow?.resolution_status === 'local') {
    // Permanent confirmation from a prior RepoDigests check - never retried.
    return verdictResult('local', cacheRow.checked_at ?? new Date().toISOString(), true)
  }

  // Absent from the registry or private, confirmed recently: not asked again (forceRefresh aside).
  if (!forceRefresh && cacheRow?.resolution_status === 'absent' && isAbsentVerdictCurrent(cacheRow.checked_at)) {
    return verdictResult('absent', cacheRow.checked_at, true)
  }

  // Rate-limit cooldown still running: no network call at all, whoever asks (except an explicit
  // forceRefresh).
  if (!forceRefresh && cacheRow?.rate_limited_until && new Date(cacheRow.rate_limited_until).getTime() > Date.now()) {
    return rateLimitedResult(cacheRow)
  }

  if (!forceRefresh && cacheRow?.checked_at) {
    const isStale = Boolean(cacheRow.cache_stale)
    const age = Date.now() - new Date(cacheRow.checked_at).getTime()
    // A cooldown that just ended is due right away; a 'failed' row at the next scan (staleRecheck.ts
    // retries it on its own growing delay, with forceRefresh).
    const retryDue = cacheRow.last_fetch_error === 'rate_limited' || (cacheRow.last_fetch_error === 'failed' && retryFailures)

    if (!isStale && age < CACHE_TTL_MS && !retryDue) {
      // A cached failure is still a failure - only a cached success reports false.
      const failure = cachedFailure(cacheRow)
      return {
        digest: cacheRow.remote_digest,
        configDigest: cacheRow.remote_config_digest,
        checkedAt: cacheRow.checked_at,
        fromCache: true,
        fetchFailed: failure !== null,
        ...(failure !== null && { failure }),
      }
    }
  }

  // ref.repository still carries an explicit registry host prefix if the user wrote one
  // (normalizeImageRef never strips it) - ociClient builds its own https://{host}/... URL,
  // so the host must be stripped here or every request would 404 against a doubled
  // hostname path. Docker Hub images virtually never carry an explicit hostname
  // (origin.hostname is null unless the user wrote "docker.io/..." explicitly), so this is
  // a no-op for the common Docker Hub case - same repository string as before this refactor.
  const ociRepository = origin.hostname !== null && ref.repository.startsWith(`${origin.hostname}/`)
    ? ref.repository.slice(origin.hostname.length + 1)
    : ref.repository

  if (origin.kind === 'dockerhub') {
    return await resolveDockerHubDigest(
      ociRepository,
      ref.tag,
      cacheKey,
      environmentId,
      imageId,
      ref.isSingleWordLibraryPrefixed,
      cacheRow,
      platform
    )
  }

  const known = knownDigestsOf(cacheRow)
  let result: DigestResult
  if (origin.kind === 'oci-generic') {
    const generic = await resolveGenericOciDigest(origin.hostname, ociRepository, ref.tag, platform, known)
    if (generic.errorKind === 'dockerhub-relay') {
      // Docker Hub relay (docker.n8n.io): resolved at registry-1.docker.io under the same repository
      // name, with Docker Hub's rules - its 429 cooldown (rateLimitCooldownMs), credentials under ociClient.ts's conditions. The
      // relay never gets a token, and its own quota is not drawn on (2026-11-08: 0 left on
      // docker.n8n.io from two addresses of this network, while registry-1 counted 98 and 100).
      return await resolveDockerHubDigest(ociRepository, ref.tag, cacheKey, environmentId, imageId, false, cacheRow, platform)
    }
    result = await applyOciDigestResult(generic, cacheKey, environmentId, 'oci-generic')
  } else {
    result = await resolveOciDigest(origin.kind, ociRepository, ref.tag, cacheKey, environmentId, platform, known)
  }
  // Same last-known fallback as Docker Hub's 429, applied here because the shared helper has no
  // cache row.
  return result.failure === 'rate-limited' ? rateLimitedResult(cacheRow) : result
}

// Derived from KNOWN_HOSTS (imageOrigin.ts) for ghcr/gcr/quay, where the classification host
// and the manifest-request host are the same value. Docker Hub's manifest API lives at a
// different host (registry-1.docker.io) than its classification host (docker.io, in
// KNOWN_HOSTS) - that entry can't be derived the same way, so it's added explicitly rather
// than silently forced through a mapping that doesn't actually support it.
const OCI_HOST_BY_KIND: Record<'dockerhub' | 'ghcr' | 'gcr' | 'quay', OciRegistryHost> = {
  dockerhub: 'registry-1.docker.io',
  ...(Object.fromEntries(
    Object.entries(KNOWN_HOSTS).filter(([, kind]) => kind !== 'dockerhub').map(([host, kind]) => [kind, host])
  ) as Record<'ghcr' | 'gcr' | 'quay', OciRegistryHost>),
}

// Shared branch logic for every OCI-resolved kind (ghcr/gcr/quay AND dockerhub) - success/
// not-found/network-error/auth-failed/malformed-challenge behave identically regardless of
// host. Domain-specific branches (library/ ambiguity, rate-limit cooldown persistence,
// credential lookup) stay in resolveDockerHubDigest, applied BEFORE this helper is reached,
// never inside it - see the internal notes for why merging these fully was rejected.
async function applyOciDigestResult(
  result: OciDigestResult,
  cacheKey: string,
  environmentId: number,
  kind: ImageOriginKind
): Promise<DigestResult> {
  const checkedAt = new Date().toISOString()

  if (result.errorKind === 'redirect-refused') {
    // Deterministic as well, but named on screen: "Access denied" would send the user checking
    // credentials that were never the cause (ociClient.ts, registryFetch).
    await setResolutionStatus(cacheKey, environmentId, 'registry_error', kind, 'redirect-refused')
    logger.warn({ image: cacheKey, kind }, `Registry answered with a redirect - refused for security, not followed ${errorRef('E023')}`)
    return failedResult('redirect-refused')
  }

  if (result.errorKind === 'auth-failed' || result.errorKind === 'malformed-challenge') {
    // Deterministic, structurally-unresolvable failure - never retried (see staleRecheck.ts's
    // registry_error short-circuit and ociClient.ts's own comment on why this is bucketed
    // away from network-error).
    await setResolutionStatus(cacheKey, environmentId, 'registry_error', kind)
    logger.warn(
      { image: cacheKey, kind, errorKind: result.errorKind },
      'OCI registry resolution failed deterministically - marked registry_error, will not retry'
    )
    return failedResult('registry')
  }

  if (result.errorKind === 'rate-limit') {
    // Only reaches this helper for ghcr/gcr/quay/oci-generic (Docker Hub intercepts it in
    // resolveDockerHubDigest). Persisted like Docker Hub's: before 2026-11, nothing was written
    // and the scan's null digests showed the image "Non surveillée" on hosts without
    // ImageManifestDescriptor (429 GHCR of 2026-11-01, see migration 0020).
    const rateLimitedUntil = await persistRateLimit(cacheKey, environmentId, rateLimitCooldownMs(result.rateLimit, false))
    logger.error({ image: cacheKey, kind, rateLimitedUntil }, `OCI manifest resolution rate-limited ${errorRef('E014')}`)
    return failedResult('rate-limited')
  }

  if (result.errorKind === 'network-error') {
    await persistFetchFailure(cacheKey, environmentId)
    logger.error({ image: cacheKey, kind, errorKind: result.errorKind }, 'OCI manifest resolution failed')
    return failedResult('failed')
  }

  if (result.errorKind === 'ssrf-blocked') {
    if (kind === 'oci-generic') {
      // Log en debug (pas d'incident, mais utile à l'utilisateur pour comprendre
      // pourquoi son host privé reste en permanence "Non surveillée" plutôt que
      // "Ancre perdue" ou une erreur réseau - sans ça, aucune trace ne distingue
      // un blocage SSRF volontaire d'un DNS mort ou d'une faute de frappe). Verdict
      // permanent, jamais retenté - mais visible en debug à chaque scan si besoin
      // de diagnostiquer (contrairement à un log "première détection uniquement").
      logger.debug({ kind, cacheKey }, 'SSRF guard blocked oci-generic host - marking untracked, no retry')
      await setResolutionStatus(cacheKey, environmentId, 'untracked', kind)
      return { digest: null, configDigest: null, checkedAt, fromCache: false, fetchFailed: false }
    }
    // Un des 4 registres de confiance dont le REALM d'authentification pointe vers une IP
    // bloquée est une anomalie sérieuse (registryHost lui-même n'est jamais validé pour ces
    // 4 hosts, voir registry.ts:404-407) - jamais un outcome attendu, à la différence du cas
    // oci-generic ci-dessus.
    await setResolutionStatus(cacheKey, environmentId, 'registry_error', kind)
    logger.error({ kind, cacheKey }, 'SSRF guard blocked a known registry host realm - investigate immediately')
    return failedResult('registry')
  }

  if (result.errorKind === 'not-found' || result.errorKind === 'access-denied') {
    // The registry's answer, not an outage: repository/tag absent, or private without valid
    // credentials (see OciErrorKind in ociClient.ts for each registry's response).
    await setResolutionStatus(cacheKey, environmentId, 'absent', kind)
    logger.info({ image: cacheKey, kind, errorKind: result.errorKind }, 'Image absent from the registry or private - untracked until re-checked')
    return verdictResult('absent', checkedAt, false)
  }

  // Success (fetchFailed: false). D1: remote_config_digest is
  // always persisted alongside remote_digest, uniformly for dockerhub/ghcr/gcr/quay - this
  // helper is the single shared success path for all four (see comment above).
  await setCachedDigest(cacheKey, environmentId, result.digest, result.configDigest, result.tagDigest ?? null, kind)
  return { digest: result.digest, configDigest: result.configDigest, checkedAt, fromCache: false, fetchFailed: false }
}

async function resolveOciDigest(
  kind: 'ghcr' | 'gcr' | 'quay',
  repository: string,
  tag: string,
  cacheKey: string,
  environmentId: number,
  platform: TargetPlatform | undefined,
  known: OciKnownDigests | undefined
): Promise<DigestResult> {
  const result = await getOciManifestDigest({
    registryHost: OCI_HOST_BY_KIND[kind],
    repository,
    tag,
    known,
    // TargetPlatform and OciTargetPlatform are structurally identical - straight passthrough.
    platform,
    // ghcr/gcr/quay ne valident pas registryHost (table statique à 4 valeurs, jamais
    // dérivée d'une référence d'image) - la garde SSRF côté registryHost est réservée à
    // oci-generic (Partie B). Champ obligatoire (pas ?:) : garde-fou délibéré pour qu'un
    // futur appelant ne puisse jamais oublier de câbler ce paramètre par omission.
    registryDispatcher: undefined,
  })

  return applyOciDigestResult(result, cacheKey, environmentId, kind)
}

// Seule fonction de résolution OCI dont le host N'est PAS un des 4 littéraux statiques -
// dérivé d'une référence d'image arbitraire (origin.hostname au site d'appel), donc validé
// par la garde SSRF (hostGuard.ts) avant tout appel réseau, à la différence de
// resolveOciDigest/resolveDockerHubDigest ci-dessus qui n'ont jamais besoin de cette étape.
async function resolveGenericOciDigest(
  hostname: string,
  repository: string,
  tag: string,
  platform: OciTargetPlatform | undefined,
  known: OciKnownDigests | undefined
): Promise<OciDigestResult> {
  const validation = await resolveAndValidateHost(hostname)
  if ('rejected' in validation) {
    return { digest: null, configDigest: null, fetchFailed: true, errorKind: 'ssrf-blocked' }
  }

  const validatedHost = asValidatedHost(hostname, validation)
  const dispatcher = buildPinnedDispatcher(validation.ip)

  return getOciManifestDigest({
    registryHost: validatedHost,
    repository,
    tag,
    platform,
    tokenCredentials: undefined,
    registryDispatcher: dispatcher,
    known,
    detectDockerHubRelay: true,
  })
}

async function resolveDockerHubDigest(
  repository: string,
  tag: string,
  cacheKey: string,
  environmentId: number,
  imageId: string,
  isSingleWordLibraryPrefixed: boolean,
  cacheRow: Awaited<ReturnType<typeof getCacheRow>>,
  platform?: TargetPlatform
): Promise<DigestResult> {
  const tokenCredentials =
    env.DOCKERHUB_USERNAME && env.DOCKERHUB_TOKEN
      ? { username: env.DOCKERHUB_USERNAME, password: env.DOCKERHUB_TOKEN }
      : undefined

  const result = await getOciManifestDigest({
    registryHost: OCI_HOST_BY_KIND.dockerhub,
    repository,
    tag,
    platform,
    tokenCredentials,
    known: knownDigestsOf(cacheRow),
    // Docker Hub est aussi une des 4 destinations de confiance - même raisonnement que
    // resolveOciDigest.
    registryDispatcher: undefined,
  })

  // Only for single-word images (library/{image}) can not-found/access-denied also mean a locally
  // built image (refined to 'local' via RepoDigests) - namespaced images fall through to the
  // shared handling below ('absent'). Rejected credentials ('auth-failed') are a configuration
  // error for any image: shared handling, registry_error.
  if (isSingleWordLibraryPrefixed && (result.errorKind === 'not-found' || result.errorKind === 'access-denied')) {
    return await resolveLibraryPrefixFailure(cacheKey, environmentId, imageId, result.errorKind)
  }

  if (result.errorKind === 'rate-limit') {
    // Expected, temporary condition - not a fetch malfunction - so INFO, not ERROR. "Erreur" only
    // without a last known digest to compare (stackView.ts); staleRecheck.ts retries it once the
    // cooldown has passed.
    const rateLimitedUntil = await persistRateLimit(cacheKey, environmentId, rateLimitCooldownMs(result.rateLimit, true))
    logger.info(
      { image: cacheKey, rateLimitedUntil },
      `Docker Hub rate limit hit - will retry after cool-down ${errorRef('E012')}`
    )

    // Fall back to whatever was already fetched by getCacheRow() before this call, stale or
    // not - no need for a second round trip to re-read the same row.
    return rateLimitedResult(cacheRow)
  }

  return applyOciDigestResult(result, cacheKey, environmentId, 'dockerhub')
}
