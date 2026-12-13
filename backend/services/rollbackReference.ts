import { logger } from '../logger'
import { getImageInspection } from './portainer'

// Référence de retour arrière (V1, T4) : avant le PUT, pour chaque service à mettre à jour, la
// référence retéléchargeable de l'image qu'il fait tourner (depot@sha256), journalisée en info. Elle sert à un
// retour arrière manuel : remplacer l'image du service par previousImage dans la stack, via Portainer.
//
// Pourquoi un digest de registre et pas l'ImageID : après le tirage, l'ancienne image est souvent absente de
// l'hôte (banc du 2026-12-06, design-b §7.5), et l'ImageID d'un hôte overlay2 est un digest de configuration,
// qu'aucun registre ne sert. RepoDigests donne le digest sous lequel le registre a servi l'image.
//
// Aucune variable n'est lue : l'inspection ne retient que RepoDigests (getImageInspection), jamais Config.

const SHA256 = /^sha256:[a-f0-9]{64}$/
const REPO_DIGEST = /^(.+)@(sha256:[a-f0-9]{64})$/
// Une inspection ne retient jamais le hissage plus longtemps que ce délai.
const INSPECTION_TIMEOUT_MS = 10_000

// Dépôt d'une référence d'image, sans tag ni digest ; null pour un digest pur (aucun dépôt).
export function repositoryOf(image: string): string | null {
  const withoutDigest = image.split('@')[0] ?? ''
  if (withoutDigest === '' || SHA256.test(image)) return null
  const lastSlash = withoutDigest.lastIndexOf('/')
  const lastColon = withoutDigest.lastIndexOf(':')
  return lastColon > lastSlash ? withoutDigest.slice(0, lastColon) : withoutDigest
}

// Forme canonique d'un dépôt pour comparer deux écritures du même : Docker Hub s'écrit nginx, library/nginx,
// docker.io/library/nginx ou index.docker.io/library/nginx.
function canonicalRepository(repository: string): string {
  let repo = repository.toLowerCase().replace(/^(docker\.io|index\.docker\.io|registry-1\.docker\.io)\//, '')
  if (!repo.includes('/')) repo = `library/${repo}`
  return repo
}

export type PreviousImageSource = 'repo-digests' | 'manifest-descriptor'

export interface PreviousImageReference {
  previousImage: string | null
  source: PreviousImageSource | null
}

// RepoDigests du même dépôt d'abord ; sinon depot@ImageManifestDescriptor.digest (containerd image store) ;
// sinon null. Une entrée d'un autre dépôt n'est jamais reprise : elle désignerait une autre image.
export function previousImageReference(
  repository: string | null,
  repoDigests: string[] | null,
  manifestDigest: string | null,
): PreviousImageReference {
  if (repository === null) return { previousImage: null, source: null }
  const wanted = canonicalRepository(repository)
  for (const entry of repoDigests ?? []) {
    const match = REPO_DIGEST.exec(entry)
    if (match?.[1] !== undefined && canonicalRepository(match[1]) === wanted) {
      return { previousImage: entry, source: 'repo-digests' }
    }
  }
  if (manifestDigest !== null && SHA256.test(manifestDigest)) {
    return { previousImage: `${repository}@${manifestDigest}`, source: 'manifest-descriptor' }
  }
  return { previousImage: null, source: null }
}

export interface RollbackTarget {
  service: string
  // Référence déclarée (repo:tag), journalisée telle quelle.
  image: string
  // Dépôt de la référence déclarée ; null si inconnu (image orpheline non résolue).
  repository: string | null
  imageId: string
  manifestDigest: string | null
}

export interface RollbackLogContext {
  jobId: string
  stackName: string
  environmentId: number
}

// Ne lève jamais : un échec de lecture se replie sur le descripteur, ou sur null avec un avertissement.
export async function logRollbackReferences(ctx: RollbackLogContext, targets: RollbackTarget[]): Promise<void> {
  await Promise.all(targets.map(async target => {
    let repoDigests: string[] | null = null
    try {
      const inspection = await getImageInspection(ctx.environmentId, target.imageId, { signal: AbortSignal.timeout(INSPECTION_TIMEOUT_MS) })
      repoDigests = inspection?.repoDigests ?? null
    } catch (err) {
      // Nom seulement : le message d'une erreur de lecture peut citer un extrait de la réponse.
      logger.warn({ jobId: ctx.jobId, stackName: ctx.stackName, service: target.service, errName: err instanceof Error ? err.name : typeof err },
        'Image inspection failed before hoist - falling back to the manifest descriptor')
    }
    const { previousImage, source } = previousImageReference(target.repository, repoDigests, target.manifestDigest)
    const line = { jobId: ctx.jobId, stackName: ctx.stackName, service: target.service, image: target.image }
    logger.info({ ...line, previousImage, source }, 'Rollback reference before hoist')
    if (previousImage === null) {
      logger.warn(line, 'No re-pullable reference for the image before hoist - manual rollback will need the previous tag')
    }
  }))
}
