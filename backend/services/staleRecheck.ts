import cron from 'node-cron'
import { db, getPreference } from '../db/client'
import { logger } from '../logger'
import { getRemoteDigest, type TargetPlatform } from './registry'
import { getEnvironmentPlatform, getStacksForEnvironment, type DiscoveredService, type DiscoveredStack } from './portainer'
import { StacksReadError } from '../lib/stacksReadError'
import { cacheKeyFor, normalizeImageRef } from './imageVersion'
import { deriveLocalDigest, writeComparison } from './digestCache'

// Dedicated from the main scan cron (CRON_SCHEDULE, weekly by default): that cron answers
// "is a newer version available", this one answers "did the digest we just wrote after a
// redeploy turn out to be verifiable" - different question, different cadence.
const RECHECK_EXPR = '*/5 * * * *'

const PREF_KEY = 'deploy.stale_retry_max_attempts'

// Transient registry failure ('failed'): retried by this cron 5 min after the first failure, then
// the delay doubles at each new failure, capped at 6 h - retried for as long as it fails, without
// hammering a registry that is down, and without waiting for the next scan (weekly by default).
const FAILED_RETRY_BASE_MS = 5 * 60 * 1000
const FAILED_RETRY_MAX_MS = 6 * 60 * 60 * 1000

export function failedRetryDelayMs(consecutiveFailures: number): number {
  return Math.min(FAILED_RETRY_BASE_MS * 2 ** Math.max(0, consecutiveFailures - 1), FAILED_RETRY_MAX_MS)
}

// Same pattern as scanner.ts's getRetentionDays(): the env var (STALE_RETRY_MAX_ATTEMPTS)
// provides the default, the preferences row is the live, user-configurable value.
export async function getStaleRetryMaxAttempts(): Promise<number> {
  const value = await getPreference(PREF_KEY)
  const parsed = parseInt(value ?? '12', 10)
  return isNaN(parsed) ? 12 : parsed
}

// In-flight guard: avoids the cron and a manual "recheck now" click double-processing the
// same cache entry concurrently.
const inFlight = new Set<string>()

function keyFor(imageName: string, environmentId: number): string {
  return `${imageName}::${environmentId.toString()}`
}

export interface RecheckOutcome {
  resolved: boolean
}

export interface RecheckEntryOptions {
  // Whether a failed attempt counts against stale_retry_count / the give-up threshold.
  // A manual "recheck now" click is an explicit bypass of the automatic cycle - it
  // shouldn't burn the budget the cron alone is meant to manage. A resolved digest
  // always resets the counter to 0 regardless, since the entry genuinely isn't stale
  // anymore no matter who triggered the fix.
  countsTowardBudget?: boolean
  // Portainer state for this environment, shared by every entry of one cron cycle - otherwise
  // read per entry (platform + containers + stacks: 3 calls each).
  readSnapshot?: () => Promise<PortainerSnapshot>
}

interface PortainerSnapshot {
  platform: TargetPlatform | undefined
  stacks: DiscoveredStack[]
}

async function readPortainerSnapshot(environmentId: number): Promise<PortainerSnapshot> {
  const [platform, stacks] = await Promise.all([getEnvironmentPlatform(environmentId), getStacksForEnvironment(environmentId)])
  return { platform: platform ?? undefined, stacks }
}

// image_digest_cache only stores the normalized cache key (e.g. "library/nginx:latest"),
// not the raw image string or Portainer imageId - both needed by getRemoteDigest to
// re-derive isSingleWordLibraryPrefixed correctly (re-normalizing an already-normalized
// key would wrongly compute it as false, since the repository already contains '/') and
// to confirm 401/404 against Portainer. Re-resolve the current container to get both.
// Stacks outside Portainer are skipped, as in the scan (scanner.ts) and on the dashboard (stackView.ts): their
// images are never compared, so no registry call is made for them, even when an old cache row still matches.
function findCurrentService(imageName: string, stacks: DiscoveredStack[]): DiscoveredService | null {
  for (const stack of stacks) {
    if (!stack.isManaged) continue
    for (const service of stack.services) {
      const ref = normalizeImageRef(service.image)
      if (cacheKeyFor(ref) === imageName) {
        return service
      }
    }
  }
  return null
}

// Core single-entry recheck cycle - the same cycle used by the cron loop below and by the
// manual "recheck now" endpoint (backend/routes/images.ts). Never duplicate this elsewhere.
export async function recheckEntry(
  imageName: string,
  environmentId: number,
  options: RecheckEntryOptions = {}
): Promise<RecheckOutcome> {
  const { countsTowardBudget = true, readSnapshot = () => readPortainerSnapshot(environmentId) } = options

  // Fetched once up front - resolution_status is checked BEFORE findCurrentService() (not
  // just inside getRemoteDigest) because findCurrentService() itself costs a real Portainer
  // call to resolve the container. Once resolution_status is 'local', that call is pure
  // waste: getRemoteDigest would short-circuit before touching Docker Hub anyway, but by
  // then the Portainer round trip has already been paid. A confirmed-local image's remote
  // digest is permanently unknowable, so "stale" here means "settled", not "needs another
  // network attempt" - clear cache_stale/stale_retry_count without ever calling out.
  // stale_retry_count is fetched here too so the give-up path below (only reached on a
  // failed attempt) doesn't need a second round trip to the same row.
  const cacheRow = await db
    .selectFrom('image_digest_cache')
    .select(['resolution_status', 'stale_retry_count'])
    .where('image_name', '=', imageName)
    .where('environment_id', '=', environmentId)
    .executeTakeFirst()

  // Settled verdicts - "stale" means "settled", not "needs another network attempt":
  // - 'local' (above) and 'absent' (the registry answered absent or private, re-checked by the scan
  //   once its verdict expires - registry.ts, ABSENT_RECHECK_MS);
  // - 'registry_error': deterministic auth-failed/malformed-challenge outcome - retrying can never
  //   succeed (see ociClient.ts on why it is bucketed away from network-error, precisely to prevent
  //   this kind of budget-burning retry).
  // "Short-circuit" in this file means "reset to zero" (see the fetchFailed===false branch below)
  // rather than freezing the row in an error state.
  const settled = cacheRow?.resolution_status
  if (settled === 'local' || settled === 'absent' || settled === 'registry_error') {
    await db
      .updateTable('image_digest_cache')
      .set({ cache_stale: 0, stale_retry_count: 0 })
      .where('image_name', '=', imageName)
      .where('environment_id', '=', environmentId)
      .execute()
    return { resolved: true }
  }

  // D4 (chantier config.digest, host-c/overlay2 - see the internal notes) :
  // 'local_digest_unavailable' means neither ImageManifestDescriptor nor a cached
  // remote_config_digest exists yet to compare against - the blocker is the LOCAL digest,
  // not the remote registry. A getRemoteDigest retry here is structurally incapable of
  // fixing that, exactly the class of budget-burning retry the digest===null/fetchFailed
  // ===false short-circuit below (July 2026) already exists to prevent for a different
  // structurally-unresolvable case.
  // Unlike 'local'/'registry_error' above, this is NOT a permanent, settled state -
  // routes/stacks.ts can flip it forward the moment remote_config_digest shows up in
  // cache, and the next full scan (scanner.ts) resets cache_stale unconditionally on
  // every row it touches regardless of this cron. So cache_stale/stale_retry_count are
  // deliberately left untouched here (never reset to 0, never incremented) - this cron
  // owns neither field's resolution for this status; it only refuses to spend a network
  // round trip and a retry-budget tick on a case it cannot structurally unblock. The row
  // stays visible to this cron every 5 minutes at near-zero cost (one cheap DB read, no
  // network call) until one of those two independent mechanisms moves it forward.
  if (cacheRow?.resolution_status === 'local_digest_unavailable') {
    return { resolved: false }
  }

  let snapshot: PortainerSnapshot
  try {
    snapshot = await readSnapshot()
  } catch (err) {
    if (!(err instanceof StacksReadError)) throw err
    // Portainer illisible : rien n'est su du conteneur. Avant 2026-11-08 la liste vide passait pour
    // « conteneur retiré » et brûlait le budget de revérification jusqu'à « Ancre perdue ». Hors
    // budget : le prochain passage du cron réessaie.
    logger.warn({ image: imageName, environmentId, reason: err.reason }, 'Portainer unreadable during stale re-verification - retried next cycle')
    return { resolved: false }
  }
  const { platform } = snapshot
  const service = findCurrentService(imageName, snapshot.stacks)

  if (!service) {
    logger.warn(
      { image: imageName, environmentId },
      'Could not resolve current container for stale re-verification (removed/renamed?) - treated as unresolved this cycle'
    )
    return recordFailedAttempt(imageName, environmentId, cacheRow?.stale_retry_count ?? 0, countsTowardBudget)
  }

  const remote = await getRemoteDigest({
    image: service.image,
    environmentId,
    imageId: service.imageId,
    platform,
    forceRefresh: true,
  })

  // A resolved digest, or digest: null + fetchFailed: false - getRemoteDigest's explicit signal
  // for "unsupported registry, no attempt made" (registry.ts), not a failed attempt. Retrying the
  // latter on a cron can never succeed, so settle it the same way a full scan would (cache_stale:
  // 0) instead of burning the retry budget toward a give-up that would otherwise never resolve
  // itself. Same row shape as the scan writes (digestCache.ts).
  if (!remote.fetchFailed) {
    await writeComparison(imageName, environmentId, deriveLocalDigest(service, remote, platform !== undefined), remote)
    return { resolved: true }
  }

  return recordFailedAttempt(imageName, environmentId, cacheRow?.stale_retry_count ?? 0, countsTowardBudget)
}

async function recordFailedAttempt(
  imageName: string,
  environmentId: number,
  previousCount: number,
  countsTowardBudget: boolean
): Promise<RecheckOutcome> {
  if (!countsTowardBudget) {
    return { resolved: false }
  }

  const nextCount = previousCount + 1

  await db
    .updateTable('image_digest_cache')
    .set({ stale_retry_count: nextCount })
    .where('image_name', '=', imageName)
    .where('environment_id', '=', environmentId)
    .execute()

  const maxAttempts = await getStaleRetryMaxAttempts()
  if (nextCount === maxAttempts) {
    logger.warn(
      { image: imageName, environmentId, attempts: nextCount },
      'Giving up cache_stale re-verification after max retries - entry remains marked stale'
    )
  }

  return { resolved: false }
}

export type RecheckTrigger = 'started' | 'already-in-progress'

// Guarded entry point - used by both the cron and the manual recheck route.
export async function triggerRecheck(
  imageName: string,
  environmentId: number,
  options: RecheckEntryOptions = {}
): Promise<RecheckTrigger> {
  const key = keyFor(imageName, environmentId)
  if (inFlight.has(key)) return 'already-in-progress'

  inFlight.add(key)
  try {
    await recheckEntry(imageName, environmentId, options)
  } finally {
    inFlight.delete(key)
  }

  return 'started'
}

// Three kinds of entries, one query:
// - cache_stale: post-deploy re-verification, within the retry budget;
// - 429 (Docker Hub, GHCR/GCR/Quay) whose rate_limited_until has passed: rechecked right away
//   rather than at the next scan (weekly by default), outside the retry budget - a rate limit is
//   not a failing verification, and a new 429 simply pushes rate_limited_until forward;
// - transient failure ('failed') whose growing delay has passed (failedRetryDelayMs from checked_at,
//   moved forward by each failure), outside the retry budget too.
// Nothing runs while a rate-limit cooldown is pending, whatever the kind.
export async function recheckStaleDigests(): Promise<void> {
  const now = Date.now()
  const entries = await db
    .selectFrom('image_digest_cache')
    .select(['image_name', 'environment_id', 'stale_retry_count', 'cache_stale', 'last_fetch_error', 'checked_at', 'fetch_failure_count', 'rate_limited_until'])
    .where(eb => eb.or([
      eb('cache_stale', '=', 1),
      eb.and([
        eb('last_fetch_error', '=', 'rate_limited'),
        eb('rate_limited_until', '<=', new Date(now).toISOString()),
      ]),
      eb('last_fetch_error', '=', 'failed'),
    ]))
    .execute()

  if (entries.length === 0) return

  const maxAttempts = await getStaleRetryMaxAttempts()

  // One Portainer read per environment and cycle, only for environments with an entry to recheck.
  // A rejection is handled by each entry that awaits it (recheckEntry); the noop catch keeps the
  // shared promise from being reported as unhandled meanwhile.
  const snapshots = new Map<number, Promise<PortainerSnapshot>>()
  const snapshotFor = (environmentId: number) => () => {
    let snapshot = snapshots.get(environmentId)
    if (snapshot === undefined) {
      snapshot = readPortainerSnapshot(environmentId)
      snapshot.catch(() => undefined)
      snapshots.set(environmentId, snapshot)
    }
    return snapshot
  }

  for (const entry of entries) {
    // A rate-limit cooldown still running holds every entry, stale ones included: recheckEntry forces
    // the call (forceRefresh), which would draw another 429 and burn the retry budget. Waits for the
    // end of the cooldown, like the scan and the dashboard.
    if (entry.rate_limited_until && new Date(entry.rate_limited_until).getTime() > now) continue
    const readSnapshot = snapshotFor(entry.environment_id)
    // A stale entry belongs to the post-deploy budget even when its last fetch also failed.
    const transient = entry.cache_stale === 1 ? null : entry.last_fetch_error
    if (transient === 'rate_limited' || transient === 'failed') {
      const failedAt = entry.checked_at !== null ? new Date(entry.checked_at).getTime() : 0
      if (transient === 'failed' && now - failedAt < failedRetryDelayMs(entry.fetch_failure_count)) continue
      await triggerRecheck(entry.image_name, entry.environment_id, { countsTowardBudget: false, readSnapshot })
      continue
    }
    if (entry.stale_retry_count >= maxAttempts) continue
    await triggerRecheck(entry.image_name, entry.environment_id, { readSnapshot })
  }
}

export function initStaleRecheckCron(): void {
  cron.schedule(RECHECK_EXPR, () => {
    void recheckStaleDigests().catch((err: unknown) => {
      logger.warn({ err: (err as Error).message }, 'recheckStaleDigests failed (non-critical)')
    })
  })

  logger.info({ expr: RECHECK_EXPR }, 'Stale digest recheck cron started')
}
