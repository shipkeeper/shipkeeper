import { load } from 'js-yaml'
import { z } from 'zod'
import { logger } from '../logger'
import { getStackFile } from './portainer'
import { CACHE_TTL_MS } from './registry'
import { normalizeImageRef, type ParsedImageRef } from './imageVersion'
import { TtlCache } from '../lib/ttlCache'
import { isDigestPinnedRef } from '../../shared/imageTag'

// Only the shape needed to look up one service's declared `image:`, and whether its image is
// built locally (`build:`, `pull_policy:`, read by localBuild.ts) - deliberately not a full
// compose-file schema. .passthrough() so unrelated compose keys (volumes, networks, extends,
// etc.) don't fail validation; they're simply never read.
//
// Known limitation (out of scope for this fix): `image:` is read verbatim. A compose file
// using variable interpolation (e.g. `image: myapp:${TAG}`), `extends:`, or a merge of
// multiple compose files would resolve to the unexpanded/unmerged literal string here -
// see composeResolver.test.ts for a test documenting this exact behavior.
const ComposeServiceSchema = z.object({
  image: z.string().optional(),
  // Forme courte (chemin) ou longue (objet) : seule sa présence compte.
  build: z.unknown().optional(),
  pull_policy: z.string().optional(),
}).passthrough()

const ComposeFileSchema = z.object({
  services: z.record(z.string(), ComposeServiceSchema).optional(),
}).passthrough()

// Value is null for a confirmed structural failure (service not found, YAML invalid) -
// cached to avoid re-parsing on every request. A transient Portainer fetch failure is
// never cached here; see resolveInner.
//
// In-memory only - resets on process restart, like scanRunning (scanner.ts). No DB
// column for this by design (see the internal notes: image_id/raw_image
// column evaluated and rejected in favor of this resolution).
//
// Migrated from a plain Map to TtlCache: this cache previously had no proactive
// eviction at all (an expired entry just sat there, treated as a miss on read, until
// overwritten by another .set() on the exact same key). TtlCache.set() now opportunistically
// sweeps every expired entry across the whole cache on each write - a real behavior
// change (memory is bounded more eagerly now), though not observable from any current
// caller: this cache has no onEvict and no exposed reset(), so nothing outside this
// file can tell the difference.
const cache = new TtlCache<string, string | null>(CACHE_TTL_MS)

// Deduplicates concurrent resolutions of the same (stackId, composeService) - e.g. a
// scan pass and a GET /stacks request racing each other - so only one getStackFile +
// parse actually runs; the rest await the same in-flight promise instead of each
// issuing a redundant Portainer call.
const inFlight = new Map<string, Promise<string | null>>()

// One service of a compose file, as far as ShipKeeper reads it. image is null when absent or
// empty (a build-only service).
export interface ComposeServiceSpec {
  name: string
  image: string | null
  hasBuild: boolean
  pullPolicy: string | null
}

type ComposeLoad =
  | { kind: 'ok'; services: ComposeServiceSpec[] }
  // Network, 5xx, timeout - never cached, retried on the next call.
  | { kind: 'fetch-failed'; err: string }
  // YAML invalid or unexpected shape - a confirmed structural failure, cached like a success.
  | { kind: 'invalid-yaml'; err: string }
  | { kind: 'invalid-shape'; issues: z.ZodIssue[] }

// Stack-level layer under the per-service cache above: one getStackFile + parse per stack,
// shared by the dangling-image resolution and the locally-built image detection
// (localBuild.ts), instead of each re-reading the same file. Shorter TTL than the per-service
// cache: a `pull_policy:` added in Portainer must lift the HISSER block within minutes, not
// after an hour.
const COMPOSE_FILE_TTL_MS = 5 * 60 * 1000
const composeCache = new TtlCache<number, ComposeLoad>(COMPOSE_FILE_TTL_MS)
const composeInFlight = new Map<number, Promise<ComposeLoad>>()

async function fetchAndParseCompose(stackId: number): Promise<ComposeLoad> {
  let fileContent: string
  try {
    fileContent = await getStackFile(stackId)
  } catch (err) {
    return { kind: 'fetch-failed', err: (err as Error).message }
  }

  let parsed: unknown
  try {
    parsed = load(fileContent)
  } catch (err) {
    return { kind: 'invalid-yaml', err: (err as Error).message }
  }

  const result = ComposeFileSchema.safeParse(parsed)
  if (!result.success) {
    return { kind: 'invalid-shape', issues: result.error.issues }
  }

  const services = Object.entries(result.data.services ?? {}).map(([name, svc]) => ({
    name,
    // An empty (or whitespace-only) `image:` is structurally present but not a usable
    // value - treat it the same as absent rather than passing '' downstream to
    // normalizeImageRef.
    image: svc.image?.trim() || null,
    hasBuild: svc.build !== undefined && svc.build !== null,
    pullPolicy: svc.pull_policy?.trim() || null,
  }))
  return { kind: 'ok', services }
}

// fresh: bypass the cache (the hoist guard decides on the file as Portainer holds it right now)
// and refresh it with what was read.
async function loadCompose(stackId: number, fresh = false): Promise<ComposeLoad> {
  if (!fresh) {
    const cached = composeCache.get(stackId)
    if (cached !== undefined) return cached
    const existing = composeInFlight.get(stackId)
    if (existing) return existing
  }

  // Everything but a fetch failure is cached: the file as read is the answer until it changes.
  const promise = fetchAndParseCompose(stackId)
    .then(loaded => {
      if (loaded.kind !== 'fetch-failed') composeCache.set(stackId, loaded)
      return loaded
    })
    .finally(() => {
      composeInFlight.delete(stackId)
    })
  composeInFlight.set(stackId, promise)
  return promise
}

// Services declared in the stack's compose file, or null when the file can't be read or
// parsed. fresh: see loadCompose. Never rejects for a known failure mode - callers that must
// refuse on an unreadable file (the hoist guard) check for null.
export async function getComposeServices(stackId: number, options: { fresh?: boolean } = {}): Promise<ComposeServiceSpec[] | null> {
  const loaded = await loadCompose(stackId, options.fresh)
  if (loaded.kind === 'ok') return loaded.services
  logger.warn({ stackId, reason: loaded.kind }, 'Compose file unavailable while checking for locally built images')
  return null
}

async function resolveInner(stackId: number, composeService: string, key: string, containerImage: string): Promise<string | null> {
  // Shared exit for every *confirmed structural* failure below - keeps the single
  // cache.set(..., null) write in one place instead of repeated at each failure branch.
  const cacheUnresolved = (): null => {
    cache.set(key, null)
    return null
  }

  let loaded = await loadCompose(stackId)

  // Conteneur affiché depot@sha256 alors que le compose en cache déclare autre chose : le compose a pu changer depuis
  // sa mise en cache (épinglage pour un retour arrière, juste après un hissage qui l'avait relu). Une relecture
  // fraîche avant de conclure ; son résultat est mis en cache pour ce conteneur (clé), donc une seule relecture par
  // conteneur. En échec : rien en cache, référence inconnue (null), le service n'est ni comparé ni hissable.
  if (loaded.kind === 'ok' && isDigestPinnedRef(containerImage)
      && loaded.services.find(svc => svc.name === composeService)?.image !== containerImage) {
    loaded = await loadCompose(stackId, true)
  }

  if (loaded.kind === 'fetch-failed') {
    // Transient failure (network, 5xx, timeout) - do not cache, retry on next call.
    logger.warn(
      { stackId, composeService, err: loaded.err },
      'Failed to fetch stack file while resolving dangling image - will retry on next scan/request'
    )
    return null
  }

  if (loaded.kind === 'invalid-yaml') {
    logger.warn(
      { stackId, composeService, err: loaded.err },
      'Failed to parse compose file while resolving dangling image - treating as unresolved'
    )
    return cacheUnresolved()
  }

  if (loaded.kind === 'invalid-shape') {
    logger.warn(
      { stackId, composeService, issues: loaded.issues },
      'Compose file did not match expected shape while resolving dangling image - treating as unresolved'
    )
    return cacheUnresolved()
  }

  const resolvedImage = loaded.services.find(svc => svc.name === composeService)?.image ?? null

  if (resolvedImage === null) {
    logger.warn(
      { stackId, composeService },
      'Compose service not found (or has no image:) while resolving dangling image - treating as unresolved'
    )
    return cacheUnresolved()
  }

  logger.info(
    { stackId, composeService, resolvedImage },
    'Resolved dangling image via compose file - cache updated'
  )
  cache.set(key, resolvedImage)
  return resolvedImage
}

// Resolves a dangling/digest-only image (e.g. `sha256:...` with no repository) back to
// its declared `image:` in the stack's compose file, via the container's
// com.docker.compose.service label. Guaranteed to never reject - every known failure
// mode (fetch, parsing, missing service) falls back to null inside resolveInner, and
// the .catch() below is a structural backstop against any unforeseen throw, so callers
// (scanner.ts, routes/stacks.ts) never need their own try/catch around this call.
//
// Clé : stack, service, conteneur et image affichée. Un conteneur recréé (retour arrière, épinglage du digest qu'un
// conteneur orphelin affichait déjà après un E024) est une nouvelle résolution, même si l'image affichée est identique.
export async function resolveDanglingImage(
  stackId: number,
  composeService: string,
  containerId: string,
  containerImage: string
): Promise<string | null> {
  const key = `${stackId.toString()}:${composeService}:${containerId}:${containerImage}`

  const cached = cache.get(key)
  if (cached !== undefined) return cached

  const existing = inFlight.get(key)
  if (existing) return existing

  const promise = resolveInner(stackId, composeService, key, containerImage)
    .catch((err: unknown) => {
      // Should never happen - every known failure mode inside resolveInner already
      // catches and returns null. Logged at ERROR (not WARN) precisely because it
      // signals a gap in that contract, not an expected failure. Not cached: an
      // unforeseen error is not a confirmed structural failure.
      logger.error(
        { stackId, composeService, err: err instanceof Error ? err.message : String(err) },
        'Unexpected error while resolving dangling image - treating as unresolved'
      )
      return null
    })
    .finally(() => {
      inFlight.delete(key)
    })
  inFlight.set(key, promise)
  return promise
}

export interface EffectiveImageRef {
  image: string
  ref: ParsedImageRef
  // A resolution was attempted (untracked pure-digest image, managed stack, compose-service
  // label present) - distinct from `resolved`, so callers that persist a confirmed-unresolved
  // status (see scanner.ts) can tell "never tried" apart from "tried and failed".
  resolutionAttempted: boolean
  resolved: boolean
}

// Pure digest that stays untracked: debug only, as this runs on every dashboard refresh. The reason a
// resolution failed is logged at warn by resolveInner, once per container while the result is cached.
function logUntrackedPureDigest(image: string, reason: 'no-stack-or-service' | 'unresolved'): void {
  logger.debug({ image, reason }, 'Image reference is a pure digest with no repository - treating as untracked')
}

// Single seam both scanner.ts (write path) and routes/stacks.ts (read path) go through to
// turn a possibly-dangling image into the ref actually used for cache keys/registry lookups -
// keeps the "detect dangling → resolve via compose → recompute ref" sequence in one place
// instead of duplicated at each call site.
//
// La référence déclarée dans le compose prime dès que le conteneur affiche une forme digest : digest pur
// (tag avancé sur l'hôte) ou depot@sha256 (épinglage réel, ou affichage de Docker). Seul le compose dit si
// l'image est épinglée par digest (V1, T5) ; illisible, la référence du conteneur reste.
export async function resolveEffectiveImageRef(
  image: string,
  portainerStackId: number | null,
  composeService: string | undefined,
  containerId: string
): Promise<EffectiveImageRef> {
  const ref = normalizeImageRef(image)

  if ((!ref.isUntracked && ref.digest === null) || portainerStackId === null || !composeService) {
    if (ref.isUntracked) logUntrackedPureDigest(image, 'no-stack-or-service')
    return { image, ref, resolutionAttempted: false, resolved: false }
  }

  const resolvedImage = await resolveDanglingImage(portainerStackId, composeService, containerId, image)
  if (resolvedImage === null) {
    if (ref.isUntracked) logUntrackedPureDigest(image, 'unresolved')
    return { image, ref, resolutionAttempted: true, resolved: false }
  }

  return { image: resolvedImage, ref: normalizeImageRef(resolvedImage), resolutionAttempted: true, resolved: true }
}
