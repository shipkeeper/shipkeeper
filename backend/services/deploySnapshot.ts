import { compareDigests } from './imageVersion'
import type { DiscoveredService } from './portainer'

// Instantané d'un service avant le PUT (conception B, §3.1 et §4) : ce que le suivi comparera aux relevés
// d'après le PUT. Module pur, sans base ni réseau : l'appelant fournit la ligne de cache de l'image.

// Champs de la ligne image_digest_cache lus pour l'instantané.
export interface SnapshotCacheRow {
  remote_digest: string | null
  remote_config_digest: string | null
}

export interface ServiceSnapshotRow {
  containerName: string
  composeService: string | null
  containerIdBefore: string
  imageIdBefore: string
  // Image à mettre à jour au moment du hissage : la règle de hasUpdate (stackView.ts), sur la même famille
  // de digests. ImageManifestDescriptor présent : digest du manifeste local contre remote_digest ; absent
  // (hôte sans containerd image store) : ImageID contre remote_config_digest.
  expectsChange: boolean
  // Image attendue après la mise à jour, dans la même famille qu'expectsChange (règle d'isConfirmedUpdate,
  // deployOutcome.ts). Sur un hôte en containerd image store, l'ImageID d'un conteneur est le digest du manifeste
  // (image simple) ou de l'index (image multi-architecture), jamais celui de la configuration :
  //  - expectedManifestDigest : remote_digest (manifeste de la plateforme), à comparer à ImageManifestDescriptor.digest
  //    du conteneur recréé ; renseigné seulement quand le conteneur avait ce descripteur avant le PUT ;
  //  - expectedImageId : remote_config_digest, à comparer à l'ImageID quand expectedManifestDigest est NULL (hôte
  //    overlay2). Gardé dans les deux cas, à titre d'information.
  // NULL : non connu. Un service attendu (expectsChange) de la famille du manifeste a toujours un remote_digest connu.
  expectedImageId: string | null
  expectedManifestDigest: string | null
}

export function snapshotService(service: DiscoveredService, cached: SnapshotCacheRow | undefined): ServiceSnapshotRow {
  const remoteConfigDigest = cached?.remote_config_digest ?? null
  const expectsChange = cached === undefined
    ? false
    : service.digest !== null
      ? compareDigests(service.digest, cached.remote_digest)
      : compareDigests(service.imageId, remoteConfigDigest)
  return {
    containerName: service.containerName,
    composeService: service.composeService ?? null,
    containerIdBefore: service.containerId,
    imageIdBefore: service.imageId,
    expectsChange,
    expectedImageId: remoteConfigDigest,
    expectedManifestDigest: service.digest !== null ? cached?.remote_digest ?? null : null,
  }
}
