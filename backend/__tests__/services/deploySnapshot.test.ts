import { describe, it, expect } from 'vitest'
import { snapshotService, type SnapshotCacheRow } from '../../services/deploySnapshot'
import type { DiscoveredService } from '../../services/portainer'

// Instantané d'un service avant le PUT (conception B, §3.1 et §4) : expects_change suit la règle de hasUpdate
// (stackView.ts) sur la même famille de digests, expected_image_id est le remote_config_digest connu, et
// expected_manifest_digest le remote_digest quand le conteneur avait un ImageManifestDescriptor (containerd image store).

function service(overrides: Partial<DiscoveredService> = {}): DiscoveredService {
  return {
    containerId: 'c-web-old', containerName: 'app-web-1', image: 'nginx:1.27', imageId: 'sha256:img-old',
    digest: 'sha256:manifest-old', state: 'running', composeService: 'web', ...overrides,
  }
}

const cache = (overrides: Partial<SnapshotCacheRow> = {}): SnapshotCacheRow =>
  ({ remote_digest: 'sha256:manifest-new', remote_config_digest: 'sha256:img-new', ...overrides })

describe('snapshotService', () => {
  it('reprend l\'Id, l\'ImageID, le nom et le service compose du conteneur', () => {
    expect(snapshotService(service(), cache())).toEqual({
      containerName: 'app-web-1', composeService: 'web', containerIdBefore: 'c-web-old', imageIdBefore: 'sha256:img-old',
      expectsChange: true, expectedImageId: 'sha256:img-new', expectedManifestDigest: 'sha256:manifest-new',
    })
  })

  it.each<[string, Partial<DiscoveredService>, SnapshotCacheRow | undefined, boolean]>([
    ['manifeste local ≠ remote_digest → attendu', {}, cache(), true],
    ['manifeste local = remote_digest → pas attendu', {}, cache({ remote_digest: 'sha256:manifest-old' }), false],
    ['remote_digest inconnu → pas attendu', {}, cache({ remote_digest: null }), false],
    // Famille stricte (D2) : avec ImageManifestDescriptor, l'ImageID n'est jamais comparé.
    ['manifeste à jour, ImageID ≠ remote_config_digest → pas attendu', {}, cache({ remote_digest: 'sha256:manifest-old' }), false],
    ['sans ImageManifestDescriptor : ImageID ≠ remote_config_digest → attendu', { digest: null }, cache({ remote_digest: null }), true],
    ['sans ImageManifestDescriptor : ImageID = remote_config_digest → pas attendu', { digest: null }, cache({ remote_config_digest: 'sha256:img-old' }), false],
    ['sans ImageManifestDescriptor : remote_config_digest inconnu → pas attendu', { digest: null }, cache({ remote_config_digest: null }), false],
    ['aucune ligne de cache (jamais sondée) → pas attendu', {}, undefined, false],
  ])('expects_change : %s', (_label, overrides, cached, expected) => {
    expect(snapshotService(service(overrides), cached).expectsChange).toBe(expected)
  })

  it.each<[string, SnapshotCacheRow | undefined, string | null]>([
    ['remote_config_digest connu', cache(), 'sha256:img-new'],
    ['remote_config_digest inconnu', cache({ remote_config_digest: null }), null],
    ['aucune ligne de cache', undefined, null],
  ])('expected_image_id : %s', (_label, cached, expected) => {
    expect(snapshotService(service(), cached).expectedImageId).toBe(expected)
  })

  // Famille de l'attendu : celle d'expects_change. ImageManifestDescriptor présent avant le PUT → le remote_digest,
  // comparé au descripteur du conteneur recréé ; absent → NULL, l'ImageID est comparé à remote_config_digest.
  it.each<[string, Partial<DiscoveredService>, SnapshotCacheRow | undefined, string | null]>([
    ['ImageManifestDescriptor présent, remote_digest connu', {}, cache(), 'sha256:manifest-new'],
    ['ImageManifestDescriptor présent, remote_digest inconnu', {}, cache({ remote_digest: null }), null],
    ['sans ImageManifestDescriptor (overlay2) → famille de la config', { digest: null }, cache(), null],
    ['aucune ligne de cache', {}, undefined, null],
  ])('expected_manifest_digest : %s', (_label, overrides, cached, expected) => {
    expect(snapshotService(service(overrides), cached).expectedManifestDigest).toBe(expected)
  })

  it('label com.docker.compose.service absent → compose_service NULL', () => {
    expect(snapshotService(service({ composeService: undefined }), cache()).composeService).toBeNull()
  })
})
