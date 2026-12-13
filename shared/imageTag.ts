// Nature d'un tag d'image (V1, T5). Partagé par le backend et le frontend : une seule règle.
//
// ShipKeeper compare le digest du tag courant à celui du registre, jamais la liste des tags. Un tag mobile
// (latest, 16, 16-alpine…) reçoit les nouvelles versions sous le même nom : « À jour » dit vrai. Un tag épinglé
// (7.2.4, 2026.11.1, sha-…) ne bouge jamais : « À jour » laisserait croire qu'aucune version plus récente
// n'existe. Il s'affiche donc « Tag inchangé ».

const MOVING_NAMES: ReadonlySet<string> = new Set(['latest', 'stable', 'release', 'main', 'master', 'edge', 'lts', 'nightly'])

// Numéro de majeure seul, avec ou sans v, avec ou sans variante commençant par une lettre : 16, v3, 16-alpine,
// 24-bookworm-slim. Trois chiffres au plus : 2026 ou 20261101 sont des dates, donc des tags figés.
const MAJOR_ONLY = /^v?\d{1,3}(-[a-z][a-z0-9._-]*)?$/i

export function isMovingTag(tag: string): boolean {
  return MOVING_NAMES.has(tag.toLowerCase()) || MAJOR_ONLY.test(tag)
}

// Tout tag non reconnu comme mobile est épinglé.
export function isPinnedTag(tag: string): boolean {
  return !isMovingTag(tag)
}

// Référence épinglée par digest : depot@sha256:… ou depot:tag@sha256:…. Un digest pur (sha256:… sans dépôt) n'en
// est pas une : Docker affiche ainsi le conteneur dont le tag a avancé sur l'hôte (référence déclarée à relire
// dans le compose).
const DIGEST_PINNED = /^[^@\s]+@sha256:[a-f0-9]{64}$/

export function isDigestPinnedRef(image: string): boolean {
  return DIGEST_PINNED.test(image)
}
