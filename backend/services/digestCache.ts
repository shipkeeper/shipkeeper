import { db } from '../db/client'
import type { DigestResult } from './registry'

// Ligne de comparaison de image_digest_cache : le digest local comparé, sa provenance et la réponse
// du registre. Un seul écrivain pour les trois moments où elle s'écrit - sondage (scanner.ts),
// revérification en arrière-plan (staleRecheck.ts) et vérification post-déploiement
// (deployQueue.ts) - pour qu'un même état ait toujours la même forme. Avant 2026-11, la
// revérification n'écrivait ni local_digest ni local_digest_source : deux images « À jour » du même
// environnement pouvaient avoir des lignes différentes (immich-server vs postgres, environnement 7).
//
// Les écritures de registry.ts (setCachedDigest, persistRateLimit, persistFetchFailure,
// setResolutionStatus) restent à part : elles décrivent la réponse du registre seule, au moment
// où elle arrive, et ce module s'appuie dessus (remote_* déjà écrits, échec marqué).

export interface LocalDigest {
  localDigest: string | null
  localDigestSource: 'manifest' | 'config' | null
}

// Digest local à comparer, même règle partout (D2/D4) : ImageManifestDescriptor s'il existe
// (comparé au digest de manifeste), sinon l'ImageID (config digest) quand le registre a renvoyé un
// config digest et que la plateforme est connue - une origine non résolvable n'en renvoie jamais.
export function deriveLocalDigest(
  service: { digest: string | null; imageId: string },
  remote: Pick<DigestResult, 'configDigest'>,
  platformKnown: boolean
): LocalDigest {
  if (service.digest !== null) return { localDigest: service.digest, localDigestSource: 'manifest' }
  if (platformKnown && remote.configDigest !== null) return { localDigest: service.imageId, localDigestSource: 'config' }
  return { localDigest: null, localDigestSource: null }
}

// Création ou mise à jour. Une réponse en échec laisse le côté distant tel que registry.ts l'a
// enregistré (derniers digests connus, échec marqué) : y écrire ses null est ce qui faisait
// passer le 429 GHCR du 2026-11-01 pour « Non surveillée ».
export async function writeComparison(
  imageName: string,
  environmentId: number,
  local: LocalDigest,
  remote: Pick<DigestResult, 'digest' | 'configDigest' | 'checkedAt' | 'fetchFailed'>
): Promise<void> {
  const remoteFields = remote.fetchFailed
    ? {}
    : { remote_digest: remote.digest, remote_config_digest: remote.configDigest, checked_at: remote.checkedAt }
  const fields = {
    local_digest: local.localDigest,
    local_digest_source: local.localDigestSource,
    cache_stale: 0,
    stale_retry_count: 0,
    ...remoteFields,
  }

  await db
    .insertInto('image_digest_cache')
    .values({ image_name: imageName, environment_id: environmentId, ...fields })
    .onConflict(oc => oc.columns(['image_name', 'environment_id']).doUpdateSet(fields))
    .execute()
}
