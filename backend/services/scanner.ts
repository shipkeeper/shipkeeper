import { db, getPreference } from '../db/client'
import { env as appEnv } from '../config/env'
import { logger } from '../logger'
import { getEnvironments, getEnvironment, getStacksForEnvironment, getEnvironmentPlatform, type DiscoveredStack } from './portainer'
import { getRemoteDigest, setResolutionStatus, setLocalDigestSourceConfig, setLocalDigestUnavailable } from './registry'
import { resolveEffectiveImageRef } from './composeResolver'
import { cacheKeyFor, compareDigests } from './imageVersion'
import { isDigestPinnedRef } from '../../shared/imageTag'
import { classifyImageOrigin, isResolvableOrigin } from './imageOrigin'
import { sendScanNotification, sendScanFailedNotification, type ScanNotificationEnvironment, type ScanFailureReason } from './ntfy'
import { generateChangelogSummary } from './llm/factory'
import { buildStacks, countErrorImages, countHoistable } from './stackView'
import { deriveLocalDigest, writeComparison } from './digestCache'

// Erreurs levées par portainerFetch (backend/services/portainer.ts) : PORTAINER_AUTH_FAILED (401),
// PORTAINER_HTTP_ERROR_<status>, sinon erreur réseau (Portainer injoignable).
function classifyScanFailure(err: unknown): ScanFailureReason {
  const message = err instanceof Error ? err.message : ''
  if (message === 'PORTAINER_AUTH_FAILED') return { kind: 'auth' }
  const http = /^PORTAINER_HTTP_ERROR_(\d+)$/.exec(message)
  if (http) return { kind: 'http', status: Number(http[1]) }
  return { kind: 'unreachable' }
}

export interface ScanResult {
  scanned: number
  updatesFound: number
  errors: number
}

let scanRunning = false
// scanRunning resets to false on server restart - safe, no orphaned state possible

export function isScanRunning(): boolean {
  return scanRunning
}

export async function purgeOldLogs(retentionDays: number): Promise<number> {
  const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000).toISOString()

  const [scanResult, deployResult] = await Promise.all([
    db.deleteFrom('scan_history').where('started_at', '<', cutoff).executeTakeFirst(),
    db.deleteFrom('deploy_history').where('started_at', '<', cutoff).executeTakeFirst(),
  ])

  return Number(scanResult.numDeletedRows ?? 0) + Number(deployResult.numDeletedRows ?? 0)
}

async function purgeOrphanCacheRows(environmentId: number, currentKeys: Set<string>): Promise<void> {
  try {
    const result = await db
      .deleteFrom('image_digest_cache')
      .where('environment_id', '=', environmentId)
      .where('image_name', 'not in', [...currentKeys])
      .executeTakeFirst()
    const deleted = Number(result.numDeletedRows)
    if (deleted > 0) logger.info({ environmentId, deleted }, 'Orphan image cache rows purged')
  } catch (err) {
    logger.warn({ environmentId, err: (err as Error).message }, 'Orphan image cache purge failed (non-critical)')
  }
}

async function getRetentionDays(): Promise<number> {
  const value = await getPreference('logs.retention_days')
  const parsed = parseInt(value ?? '90', 10)
  return isNaN(parsed) ? 90 : parsed
}

export async function runScan(
  triggeredBy: 'cron' | 'manual' | 'airflow',
  actor: string,
  environmentId?: number
): Promise<ScanResult> {
  if (scanRunning) {
    throw new Error('SCAN_IN_PROGRESS')
  }

  scanRunning = true
  const startedAt = new Date().toISOString()
  let totalScanned = 0
  let totalUpdates = 0
  let totalStacksToHoist = 0
  let totalImagesToUpdate = 0
  let totalErrors = 0
  const environmentSummaries: ScanNotificationEnvironment[] = []

  try {
    // Scoped scan (single environment): skip the full /api/endpoints loop
    let environments: Awaited<ReturnType<typeof getEnvironments>>
    try {
      environments = environmentId === undefined
        ? await getEnvironments()
        : await getEnvironment(environmentId).then(e => (e ? [e] : []))
    } catch (err) {
      // Aucun environnement n'a pu être listé : le sondage échoue en entier. Notification dédiée
      // (fire-and-forget, ne lève jamais), puis l'erreur remonte comme avant à l'appelant -
      // route manuelle (500) ou tâche cron (journalisée, voir scheduler.ts).
      void sendScanFailedNotification(classifyScanFailure(err))
      throw err
    }

    // getEnvironment renvoie null sur toute erreur Portainer : l'environnement demandé n'a pas
    // été sondé et doit apparaître dans la notification (nom inconnu → identifiant).
    if (environmentId !== undefined && environments.length === 0) {
      environmentSummaries.push({ name: `#${environmentId.toString()}`, status: 'unreachable', stacksToHoist: 0, imagesToUpdate: 0, errors: 0 })
    }

    for (const env of environments) {
      let envsOffline = 0

      if (env.status !== 1) {
        envsOffline = 1
        await db
          .insertInto('scan_history')
          .values({
            started_at: startedAt,
            finished_at: new Date().toISOString(),
            environment: env.name,
            stacks_total: 0,
            updates_found: 0,
            errors: 0,
            envs_offline: envsOffline,
            triggered_by: triggeredBy,
            actor,
          })
          .execute()
        environmentSummaries.push({ name: env.name, status: 'offline', stacksToHoist: 0, imagesToUpdate: 0, errors: 0 })
        continue
      }

      let stacks: DiscoveredStack[] = []
      let stacksUnreachable = false
      try {
        stacks = await getStacksForEnvironment(env.id)
      } catch (err) {
        // Environnement non sondé (StacksReadError, E022) : envs_offline - sondage « error » dans les
        // Logs - et « non sondé » dans la notification, jamais « success, 0 stack ».
        logger.warn({ environmentId: env.id, err: (err as Error).message }, 'Failed to get stacks for environment - environment not scouted')
        envsOffline = 1
        stacksUnreachable = true
      }

      // Resolved once per environment - the manifest platform to compare
      // against is fixed for the lifetime of this environment's scan pass
      const platform = await getEnvironmentPlatform(env.id) ?? undefined

      // Clés de cache de tous les conteneurs de l'environnement (en cours ou arrêtés), clé effective
      // comprise pour une image dangling résolue : base de la purge des lignes orphelines ci-dessous.
      const currentKeys = new Set<string>()

      // updatesFound compte des services (conteneurs) : historique de sondage et ScanResult.
      // La notification, elle, compte des stacks - voir stacksToHoist plus bas.
      let updatesFound = 0
      // Vérifications interrompues par une exception (rien n'a pu être écrit pour ce service) - garde
      // de la purge ci-dessous. Distinct des images affichées « Erreur », comptées sur la vue plus bas.
      let checkFailures = 0

      for (const stack of stacks) {
        // Stack hors Portainer (conteneurs lancés hors stack) : affichée « Non surveillée » sans
        // comparaison (stackView.ts) - aucun appel registre pour un résultat jamais affiché. Avant
        // 2026-11-08 chacune de ses images était résolue à chaque sondage (demo-site, host-a).
        // Ses lignes de cache sont purgées avec les orphelines (currentKeys).
        if (!stack.isManaged) continue
        for (const service of stack.services) {
          try {
            const { image: effectiveImage, ref, resolutionAttempted, resolved } =
              await resolveEffectiveImageRef(service.image, stack.portainerStackId, service.composeService, service.containerId)

            // Épinglée par digest dans le compose (T5) : aucun appel registre, aucune ligne de cache.
            if (isDigestPinnedRef(effectiveImage)) continue

            if (resolutionAttempted && !resolved) {
              // Only reachable for dangling/pure-digest images (ref.isUntracked) - always
              // kind 'local', never ghcr/gcr/quay (confirmed: getRemoteDigest's own
              // local/untracked short-circuit never writes resolution_status, so this is
              // the only writer for these images).
              await setResolutionStatus(cacheKeyFor(ref), env.id, 'unresolved', 'local')
            }

            const normalizedKey = cacheKeyFor(ref)
            currentKeys.add(normalizedKey)
            // Unknown environment architecture → skip remote comparison rather than
            // risk a false positive against an assumed default platform (e.g. amd64)
            const remote = platform !== undefined
              ? await getRemoteDigest({ image: effectiveImage, environmentId: env.id, imageId: service.imageId, platform, retryFailures: true })
              : { digest: null, configDigest: null, checkedAt: new Date().toISOString(), fromCache: false, fetchFailed: false }
            // Same derivation as the background recheck and the post-deploy verification
            // (digestCache.ts): ImageManifestDescriptor first, else the D2/D4 config fallback below.
            const local = deriveLocalDigest(service, remote, platform !== undefined)
            const hasUpdate = compareDigests(local.localDigest, local.localDigestSource === 'config' ? remote.configDigest : remote.digest)

            // D2/D4 fallback (migrated from routes/stacks.ts - see the internal notes,
            // session 2026-08-21 "Non surveillée sur host-c"): ImageManifestDescriptor absent
            // (localDigest === null) but the image's origin is resolvable - compare the local
            // ImageID (config digest) against remote.configDigest resolved in THIS SAME pass,
            // instead of caching it here and comparing later in a separate GET /stacks request
            // (the two-scan gap this migration exists to close - see this session's diagnosis).
            if (service.digest === null && platform !== undefined && isResolvableOrigin(classifyImageOrigin(effectiveImage).kind)) {
              const cachedRow = await db
                .selectFrom('image_digest_cache')
                .select(['resolution_status', 'local_digest_source'])
                .where('image_name', '=', normalizedKey)
                .where('environment_id', '=', env.id)
                .executeTakeFirst()

              if (local.localDigestSource === 'config') {
                // clearsStaleGuard: only true when the cached row still carries THIS fallback's
                // own 'local_digest_unavailable' marker from a previous pass - never a
                // resolution_status set by an unrelated mechanism (e.g. 'unresolved' from the
                // dangling-image branch above). See setLocalDigestSourceConfig's doc comment.
                const clearsStaleGuard = cachedRow?.resolution_status === 'local_digest_unavailable'
                if (cachedRow?.local_digest_source !== 'config' || clearsStaleGuard) {
                  await setLocalDigestSourceConfig(normalizedKey, env.id, clearsStaleGuard)
                }
              } else if (
                // PRIORITY INVARIANT: fetchFailed discriminates a genuine registry failure
                // (network-error/rate-limit/auth-failed - already governed by registry_error/
                // rate-limit cooldown in registry.ts, never retried here) from the "unsupported
                // registry, no attempt made" signal (staleRecheck.ts:168-171) - the ONLY case
                // legitimate for 'local_digest_unavailable'. Never relax this to just
                // `remote.digest === null` alone, or a real network failure would be silently
                // downgraded from the "Erreur" badge to "Local indisponible".
                remote.digest === null &&
                remote.fetchFailed === false &&
                // Only on a row no other mechanism has ruled on. 'local' (confirmed locally built,
                // written by getRemoteDigest a few lines up in this very pass) and 'untracked' (SSRF
                // verdict) are permanent and must survive: overwriting 'local' here (f83fdce, kept by
                // d363c77) showed a locally built image as "Local indisponible" and made every scan
                // re-query Docker Hub for it. Also covers 'local_digest_unavailable' itself (no rewrite).
                !cachedRow?.resolution_status
              ) {
                await setLocalDigestUnavailable(normalizedKey, env.id)
              }
            }

            await writeComparison(normalizedKey, env.id, local, remote)

            if (hasUpdate) {
              updatesFound++
              // Texte serveur : DEFAULT_LANGUAGE (la langue de l'UI est un choix par navigateur).
              const summary = await generateChangelogSummary(effectiveImage, null, null, appEnv.DEFAULT_LANGUAGE)
              if (summary !== null) {
                await db
                  .updateTable('image_digest_cache')
                  .set({ llm_summary: summary })
                  .where('image_name', '=', normalizedKey)
                  .where('environment_id', '=', env.id)
                  .execute()
              }
            }
          } catch (err) {
            logger.warn(
              { stack: stack.name, image: service.image, err: (err as Error).message },
              'Failed to check image digest'
            )
            checkFailures++
          }
        }
        totalScanned++
      }

      // Lignes orphelines : plus aucun conteneur de l'environnement ne les référence (tag changé,
      // stack supprimée - cas immich-server:release, environnement 7). Purgées ici plutôt qu'à la
      // lecture ou par le job quotidien : ce passage détient déjà la liste exacte des clés courantes,
      // sans appel Portainer supplémentaire ni seconde dérivation des clés (images dangling). Purge
      // sautée sur toute incertitude : liste illisible (StacksReadError - avant 2026-11-08 un échec
      // renvoyait [] et la garde testait la liste vide), ou vérification d'un service interrompue.
      // Une liste lue et vide veut dire « aucune stack » : ses lignes sont bien orphelines.
      if (!stacksUnreachable && checkFailures === 0) {
        await purgeOrphanCacheRows(env.id, currentKeys)
      }

      // Stacks à hisser = compteur « Mises à jour » du tableau de bord pour cet environnement :
      // même calcul (buildStacks puis isHoistable, ceux de GET /api/stacks) sur le cache que ce
      // sondage vient de remplir - aucun appel registre supplémentaire. Seules y figurent les
      // stacks réellement hissables, exactement comme à l'écran.
      // Erreurs = images affichées « Erreur » sur cette même vue (countErrorImages), plus les
      // vérifications interrompues. Avant 2026-11-08 seules ces dernières comptaient : trois sondages
      // à errors: 0 alors que shipkeeper (host-a) et n8n (host-b) s'affichaient « Erreur ».
      let stacksToHoist = 0
      let imagesToUpdate = 0
      let errorImages = 0
      if (stacks.length > 0) {
        try {
          const view = await buildStacks(env.id, stacks, platform)
          const counts = countHoistable(view)
          stacksToHoist = counts.stacksToHoist
          imagesToUpdate = counts.imagesToUpdate
          errorImages = countErrorImages(view)
        } catch (err) {
          logger.warn({ environmentId: env.id, err: (err as Error).message }, 'Failed to compute dashboard view for scan notification')
          checkFailures++
        }
      }
      const errors = errorImages + checkFailures

      totalUpdates += updatesFound
      totalStacksToHoist += stacksToHoist
      totalImagesToUpdate += imagesToUpdate
      totalErrors += errors

      await db
        .insertInto('scan_history')
        .values({
          started_at: startedAt,
          finished_at: new Date().toISOString(),
          environment: env.name,
          stacks_total: stacks.length,
          updates_found: updatesFound,
          errors,
          envs_offline: envsOffline,
          triggered_by: triggeredBy,
          actor,
        })
        .execute()

      environmentSummaries.push({
        name: env.name,
        status: stacksUnreachable ? 'unreachable' : 'scanned',
        stacksToHoist,
        imagesToUpdate,
        errors,
      })
    }

    // Fire-and-forget : la notification ne retarde pas la réponse du sondage manuel.
    void sendScanNotification({
      stacksToHoist: totalStacksToHoist,
      imagesToUpdate: totalImagesToUpdate,
      environments: environmentSummaries,
    })

    const retentionDays = await getRetentionDays()
    purgeOldLogs(retentionDays).catch((err: unknown) => {
      logger.warn({ err: (err as Error).message }, 'purgeOldLogs failed (non-critical)')
    })

    logger.info(
      { triggeredBy, scanned: totalScanned, updatesFound: totalUpdates, errors: totalErrors },
      'Scan completed'
    )

    return { scanned: totalScanned, updatesFound: totalUpdates, errors: totalErrors }
  } finally {
    scanRunning = false
  }
}
