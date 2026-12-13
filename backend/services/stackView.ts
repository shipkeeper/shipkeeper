import { getRemoteDigest } from './registry'
import { cachedFailure } from '../lib/fetchFailure'
import { resolveEffectiveImageRef } from './composeResolver'
import { getStaleRetryMaxAttempts } from './staleRecheck'
import { cacheKeyFor, compareDigests, normalizeImageRef } from './imageVersion'
import { classifyImageOrigin, isResolvableOrigin } from './imageOrigin'
import { getEnvironmentPlatform, getStacksForEnvironment, type DiscoveredStack, type EnvironmentPlatform } from './portainer'
import { db } from '../db/client'
import { env } from '../config/env'
import { isExcludedStack } from '../lib/stackExclusion'
import { getActiveDeployStackIds } from './deployQueue'
import { findLocalBuildService } from './localBuild'
import type { Stack, StackStatus, ImageInfo, HoistBlocker, FetchFailure, UntrackedReason } from '../../shared/types'
import { computeStatus, imageStatus } from '../../shared/statusPriority'
import { isDigestPinnedRef } from '../../shared/imageTag'

// Vue « tableau de bord » des stacks d'un environnement : statut de chaque stack et de ses images,
// calculé depuis le cache des digests. Source unique de vérité pour GET /api/stacks ET pour le
// décompte de la notification de sondage (scanner.ts) - les deux affichent donc toujours les mêmes
// nombres. Déplacé tel quel depuis routes/stacks.ts.
export async function buildStacks(
  environmentId: number,
  discoveredStacks: DiscoveredStack[],
  platform: EnvironmentPlatform | undefined
): Promise<Stack[]> {
  const staleRetryMaxAttempts = await getStaleRetryMaxAttempts()
  const deployingStackIds = await getActiveDeployStackIds(environmentId)

  const stacks: Stack[] = []

  for (const discovered of discoveredStacks) {
    const images: ImageInfo[] = []

    const seenImages = new Set<string>()
    for (const service of discovered.services) {
      if (seenImages.has(service.image)) continue
      seenImages.add(service.image)

      const ref = normalizeImageRef(service.image)

      if (!discovered.isManaged) {
        const normalizedKey = cacheKeyFor(ref)
        const untrackedCache = await db
          .selectFrom('image_digest_cache')
          .select(['llm_summary', 'rate_limited_until', 'cache_stale', 'stale_retry_count'])
          .where('image_name', '=', normalizedKey)
          .where('environment_id', '=', environmentId)
          .executeTakeFirst()
        const untrackedCacheStale = Boolean(untrackedCache?.cache_stale)
        images.push({
          name: service.image,
          cacheKey: normalizedKey,
          currentTag: ref.tag,
          localDigest: service.digest,
          remoteDigest: null,
          hasUpdate: false,
          semverLatest: null,
          llmSummary: untrackedCache?.llm_summary ?? null,
          isUntracked: true,
          rateLimitedUntil: untrackedCache?.rate_limited_until ?? null,
          cacheStale: untrackedCacheStale,
          hasError: false,
          staleRetryExhausted: untrackedCacheStale && (untrackedCache?.stale_retry_count ?? 0) >= staleRetryMaxAttempts,
          // Not managed by Portainer at all - the config-digest fallback (D2/D4) never
          // runs for this branch, so this status can never apply here.
          localDigestUnresolved: false,
          pendingFirstScan: false,
          fetchError: null,
          lastValidDataAt: null,
          untrackedReason: 'unmanaged',
          verifiedVia: null,
        })
        continue
      }

      // A dangling/digest-only image (post-deploy failure retagging the previous image,
      // see the internal notes) can't be resolved against any registry under its
      // raw digest - try to recover the declared `image:` from the stack's compose file
      // before giving up on it as untracked. Read path never persists resolution_status
      // for the pre-existing local/unresolved cases (unlike scanner.ts) -
      // resolutionAttempted/resolved are intentionally unused here. The config-digest
      // fallback and its 'local_digest_unavailable' guard below (D2/D4) are the one
      // deliberate exception to that invariant - see the internal notes.
      const { image: effectiveImage, ref: effectiveRef } =
        await resolveEffectiveImageRef(service.image, discovered.portainerStackId, service.composeService, service.containerId)

      // Épinglée par digest dans le compose (T5) : jamais comparée au registre, jamais hissable.
      if (isDigestPinnedRef(effectiveImage)) {
        images.push(digestPinnedImage(effectiveImage, cacheKeyFor(effectiveRef)))
        continue
      }

      const kind = classifyImageOrigin(effectiveImage).kind
      const trackedCacheKey = cacheKeyFor(effectiveRef)

      const cached = await db
        .selectFrom('image_digest_cache')
        .select([
          'llm_summary',
          'rate_limited_until',
          'cache_stale',
          'stale_retry_count',
          'remote_config_digest',
          'resolution_status',
          'registry_error_reason',
          'resolved_registry',
          'local_digest_source',
          'last_fetch_error',
          'remote_checked_at',
        ])
        .where('image_name', '=', trackedCacheKey)
        .where('environment_id', '=', environmentId)
        .executeTakeFirst()

      let localDigest: string | null = service.digest
      let localDigestSource: 'manifest' | 'config' | null = localDigest !== null ? 'manifest' : null
      // "No registry has this image" verdicts (registry.ts): 'local' (locally built, RepoDigests
      // empty), 'untracked' (SSRF-blocked oci-generic host) and 'absent' (the registry answered
      // absent or private - re-checked by the scan once ABSENT_RECHECK_MS has passed). Read here,
      // not only in getRemoteDigest: with ImageManifestDescriptor present, getRemoteDigest's
      // short-circuit (digest null, fetchFailed false) would otherwise read as a false "À jour".
      const resolutionStatus = cached?.resolution_status ?? null
      let untrackedReason: UntrackedReason | null =
        resolutionStatus === 'absent' || resolutionStatus === 'local' ? resolutionStatus : null
      const confirmedNoRegistry = untrackedReason !== null || resolutionStatus === 'untracked'
      let isUntracked =
        confirmedNoRegistry ||
        !isResolvableOrigin(kind) ||
        localDigest === null ||
        // Environment architecture undetectable - comparing against an assumed
        // default platform (e.g. amd64) risks a false "update available"
        platform === undefined

      let remoteDigest: string | null = null
      let hasUpdate = false
      let fetchError: FetchFailure | null = null
      let localDigestUnresolved = false
      let pendingFirstScan = false

      // D2/D4: ImageManifestDescriptor absent (service.digest === null) but the image's
      // origin is resolvable - fall back to comparing the local ImageID (a config digest,
      // content-addressable per the OCI image-spec - see the internal notes) to
      // remote_config_digest already resolved by scanner.ts. Never runs when IMD is
      // present - zero behavior change for host-b/host-a (D2). localDigest and
      // remoteDigest stay in the same digest family in this branch, never mixed with the
      // manifest-digest comparison below (strict priority, D2).
      // platform === undefined also gates this block out entirely (not just the getRemoteDigest
      // call below) - a cached remote_config_digest may have been resolved for a different
      // platform than the one actually running here, and comparing against it risks the exact
      // false "update available" the platform === undefined guard above already exists to
      // prevent. Same outcome as before this fallback existed: isUntracked stays true via the
      // initial computation, untouched by this block.
      //
      // Pure read from here on - the resolution/comparison decision AND the two writes that
      // used to live in this branch (setLocalDigestSourceConfig/setLocalDigestUnavailable)
      // have moved to scanner.ts, at the point where remote_config_digest is resolved in the
      // same pass it's compared (see the internal notes, "consolidation D2/D4" -
      // this is what closes the "two scans to resolve" gap diagnosed earlier this session).
      if (service.digest === null && isResolvableOrigin(kind) && platform !== undefined && !confirmedNoRegistry) {
        // executeTakeFirst() resolves to undefined for "no row" in production (Kysely
        // convention) - the null branch here is for the test suite's own mock convention
        // (backend/__tests__/routes/stacks.test.ts's makeCacheChain defaults to null, and
        // several tests pass it explicitly), not a real Kysely return value. Kept as a
        // defensive equivalence with the rest of this function, which already tolerates
        // either via optional chaining (`cached?.x`).
        if (cached === undefined || cached === null) {
          // No image_digest_cache row at all for this image/environment pair - scanner.ts
          // has never touched it, distinct from 'local_digest_unavailable' (scanner ran and
          // genuinely couldn't compare). isUntracked stays true via the initial computation.
          pendingFirstScan = true
        } else {
          const remoteConfigDigest = cached.remote_config_digest ?? null
          // Nothing is asked of the registry on this path - a failure recorded by the last scan or
          // recheck (registry.ts) is the only way it can show here. Without it, a 429 left the
          // image "Non surveillée" (GHCR, 2026-11-01).
          fetchError = cachedFailure(cached)

          if (remoteConfigDigest !== null) {
            localDigest = service.imageId
            localDigestSource = 'config'
            remoteDigest = remoteConfigDigest
            hasUpdate = compareDigests(localDigest, remoteDigest)
            isUntracked = false
          } else if (fetchError === null && cached.resolution_status === 'local_digest_unavailable') {
            // Persisted by scanner.ts (last-resort guard, not the generic 'untracked'
            // bucket) - the origin IS resolvable, there's simply nothing to compare yet. A failure
            // recorded before any config digest was known shows "Erreur" instead.
            localDigestUnresolved = true
          }
        }
      }

      // getRemoteDigest is also called by scanner.ts for the same cache rows. A GET here and a
      // scheduled scan can both hit an expired/stale cache for the same image at the same time,
      // race to refetch, and the loser overwrites the winner's write. Bounded and self-healing by
      // design: CACHE_TTL_MS (1h) caps the window, both writes are single-statement upserts (no
      // partial state), and the worst outcome - a transient 'registry_error' from whichever call
      // lost the race - is already the retry category staleRecheck.ts exists to absorb. Evaluated
      // and deliberately left as-is (see the internal notes, entry 2026-08-22 -
      // 'GET /stacks non-idempotent write audit'). Do not add an application-level lock or move
      // this call out of the read path without re-reading that entry first.
      if (!isUntracked && localDigestSource !== 'config') {
        const result = await getRemoteDigest({ image: effectiveImage, environmentId, imageId: service.imageId, platform })
        remoteDigest = result.digest
        hasUpdate = compareDigests(localDigest, remoteDigest)
        fetchError = result.fetchFailed ? result.failure ?? 'failed' : null
        untrackedReason ??= result.verdict ?? null
        // No remote digest and no failure: nothing to compare against (confirmed local on this very
        // call, SSRF verdict, tag absent from the registry) - "Non surveillée", never "À jour".
        if (remoteDigest === null && fetchError === null) isUntracked = true
      }

      // One rule for both comparison paths: remoteDigest is the digest compared (manifest, or config
      // on the D2/D4 path).
      const hasError = isErrorShown(fetchError, remoteDigest !== null)

      const cacheStale = Boolean(cached?.cache_stale)

      images.push({
        name: effectiveImage,
        cacheKey: trackedCacheKey,
        currentTag: effectiveRef.tag,
        localDigest,
        remoteDigest,
        hasUpdate,
        semverLatest: null,
        llmSummary: cached?.llm_summary ?? null,
        isUntracked,
        rateLimitedUntil: cached?.rate_limited_until ?? null,
        cacheStale,
        hasError,
        staleRetryExhausted: cacheStale && (cached?.stale_retry_count ?? 0) >= staleRetryMaxAttempts,
        localDigestUnresolved,
        pendingFirstScan,
        fetchError,
        lastValidDataAt: cached?.remote_checked_at ?? null,
        untrackedReason,
        // Image written under another host (oci-generic) but resolved at Docker Hub: a Docker Hub
        // relay (registry.ts). resolved_registry is written by each registry answer.
        verifiedVia: kind === 'oci-generic' && cached?.resolved_registry === 'dockerhub' ? 'dockerhub' : null,
      })
    }

    const stackStatus: StackStatus = !discovered.isManaged ? 'untracked' : computeStatus(images)

    const isExcluded = isExcludedStack(discovered.name)
    const stackId = discovered.portainerStackId
    const structuralBlocker = hoistBlockerFor({
      isManaged: discovered.isManaged,
      isExcluded,
      gitManaged: discovered.gitManaged,
      deploying: stackId !== null && deployingStackIds.has(stackId),
    })
    // Image construite localement : seul blocage qui demande le compose (lu par composeResolver, en
    // cache). Évalué seulement quand il déciderait de HISSER - stack sans autre blocage, avec une
    // mise à jour - pour ne pas relire le compose de chaque stack à chaque affichage.
    const hoistBlocker: HoistBlocker | null = structuralBlocker ?? (
      stackId !== null && images.some(img => img.hasUpdate) && await findLocalBuildService(stackId, environmentId) !== null
        ? 'local-build'
        : null
    )

    stacks.push({
      id: discovered.portainerStackId,
      name: discovered.name,
      environmentId,
      environmentName: '',
      status: stackStatus,
      images,
      isShipKeeper: discovered.name === env.SHIPKEEPER_STACK_NAME,
      isExcluded,
      isManaged: discovered.isManaged,
      gitManaged: discovered.gitManaged,
      hoistable: isHoistable({ images, hoistBlocker }),
      hoistBlocker,
      checkedAt: new Date().toISOString(),
    })
  }

  return stacks
}

// Vue d'une seule stack, celle de GET /api/stacks (mêmes lectures Portainer, même buildStacks) : la route de hissage
// y applique isHoistable avant de créer un job. null : aucun conteneur relevé pour cette stack. Lève si Portainer est
// illisible (StacksReadError).
export async function readStackView(stackId: number, environmentId: number): Promise<Stack | null> {
  const platformRead = getEnvironmentPlatform(environmentId)
  platformRead.catch(() => undefined)
  const discovered = (await getStacksForEnvironment(environmentId)).filter(s => s.portainerStackId === stackId)
  const platform = await platformRead ?? undefined
  return (await buildStacks(environmentId, discovered, platform))[0] ?? null
}

// Image épinglée par digest : « Non surveillée », raison digest-pinned, sans lecture du cache ni du registre.
function digestPinnedImage(name: string, cacheKey: string): ImageInfo {
  return {
    name, cacheKey, currentTag: '', localDigest: null, remoteDigest: null, hasUpdate: false, semverLatest: null,
    llmSummary: null, isUntracked: true, rateLimitedUntil: null, cacheStale: false, hasError: false,
    staleRetryExhausted: false, localDigestUnresolved: false, pendingFirstScan: false, fetchError: null,
    lastValidDataAt: null, untrackedReason: 'digest-pinned', verifiedVia: null,
  }
}

// « Erreur » seulement quand l'échec laisse sans donnée exploitable, ou qu'il est définitif. Une panne
// passagère - limite de débit (429) ou 'failed' (réseau, 5xx, anomalie), tout registre - avec un digest
// précédent valide garde le statut calculé : la comparaison sur le dernier digest connu reste valable,
// et « Erreur » passe devant tout dans le badge agrégé - un 429 Docker Hub aurait mis en rouge toutes
// les stacks Docker Hub pendant 6 h, mises à jour masquées comprises. Un refus définitif ('registry' :
// identifiants rejetés, challenge malformé) reste « Erreur » : il ne se résoudra pas seul.
// Seule source de cette règle : la vue (buildStacks) et le compteur du sondage (scanner.ts) l'appliquent.
export function isErrorShown(failure: FetchFailure | null, hasLastKnownDigest: boolean): boolean {
  if (failure === null) return false
  if (failure === 'registry' || failure === 'redirect-refused') return true
  return !hasLastKnownDigest
}

// Blocage structurel du hissage, évalué dans cet ordre (le premier trouvé est le motif affiché),
// puis 'local-build' (buildStacks, localBuild.ts). Indépendant des statuts d'affichage : une image
// en erreur ou non surveillée n'empêche pas le redéploiement de la stack, il ne la décrit pas.
export function hoistBlockerFor(stack: {
  isManaged: boolean
  isExcluded: boolean
  gitManaged: boolean
  deploying: boolean
}): HoistBlocker | null {
  if (!stack.isManaged) return 'unmanaged'
  if (stack.isExcluded) return 'excluded'
  if (stack.gitManaged) return 'git-managed'
  if (stack.deploying) return 'deploying'
  return null
}

// Une stack est-elle réellement hissable depuis ShipKeeper ? Seule définition du « à hisser » :
// le résultat est exposé par GET /api/stacks (Stack.hoistable), et c'est lui que lisent le compteur
// du tableau de bord, l'indicateur de flotte, le bouton HISSER et la notification de sondage.
// Calculé service par service : il suffit qu'un service ait une mise à jour applicable par HISSER
// (nouvelle image pour le même tag, hasUpdate), quel que soit le statut agrégé de la stack - dont
// la priorité (error > … > update-available) ne sert qu'au badge.
export function isHoistable(stack: Pick<Stack, 'images' | 'hoistBlocker'>): boolean {
  // Chantier G : c'est ici que s'ouvrira le cas des stacks Git dont la mise à jour porte sur un tag
  // flottant (stratégie digest). Les appelants ne lisent que ce résultat : ils n'auront pas à changer.
  return stack.hoistBlocker === null && stack.images.some(img => img.hasUpdate)
}

// Décompte de la notification de sondage. imagesToUpdate suit la même règle : les images à mettre à
// jour des seules stacks hissables (dédupliquées par stack, une image partagée par deux stacks
// compte dans chacune).
// Images affichées « Erreur » : imageStatus, la fonction qui choisit le badge de chaque image à
// l'écran (StackCardDetail), sur la vue de buildStacks - le compteur du sondage (scan_history.errors,
// notification) ne peut donc pas diverger de l'affichage.
export function countErrorImages(stacks: Stack[]): number {
  return stacks.reduce((n, s) => n + s.images.filter(img => imageStatus(img) === 'error').length, 0)
}

export function countHoistable(stacks: Stack[]): { stacksToHoist: number; imagesToUpdate: number } {
  const hoistable = stacks.filter(s => s.hoistable)
  return {
    stacksToHoist: hoistable.length,
    imagesToUpdate: hoistable.reduce((n, s) => n + s.images.filter(i => i.hasUpdate).length, 0),
  }
}
