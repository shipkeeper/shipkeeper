// Liste blanche volontaire - jamais l'objet d'erreur/cause brut, jamais de JSON.stringify
// d'un objet inconnu. La redaction Pino (backend/logger.ts) ne couvre que des chemins
// précis (*.apiKey, *.token, *.password, *.secret, en-têtes d'auth) - rien de générique
// pour un champ imprévu qu'un objet d'erreur brut pourrait porter. Chaque champ ci-dessous
// est connu et sûr : address/port/hostname/syscall décrivent la connexion réseau en échec
// (jamais une URL avec credentials - la clé Portainer voyage en en-tête, jamais dans l'URL).
export interface ErrorCauseInfo {
  name?: string
  message?: string
  code?: string
  syscall?: string
  address?: string
  port?: number
  hostname?: string
  // AggregateError (Node >=20, autoSelectFamily actif par défaut) remonte plusieurs échecs
  // de connexion (ex: IPv4 et IPv6 pour le même hostname) dans .errors, jamais dans .cause.
  errors?: ErrorCauseInfo[]
}

const MAX_DEPTH = 5
const MAX_AGGREGATE_ERRORS = 3
const MAX_MESSAGE_LENGTH = 500
const TRUNCATION_SUFFIX = '…[tronqué]'

function truncateMessage(message: string): string {
  return message.length > MAX_MESSAGE_LENGTH
    ? message.slice(0, MAX_MESSAGE_LENGTH) + TRUNCATION_SUFFIX
    : message
}

// `seen` est partagé avec describeError (même Set, jamais recréé) : un objet déjà visité
// via .cause OU via .errors ne doit jamais être réextrait, qu'il boucle sur lui-même ou
// qu'il soit référencé deux fois depuis des branches différentes. `allowNestedErrors` borne
// la descente dans .errors à un seul niveau (jamais false → true) : un AggregateError
// imbriqué dans le .errors d'un autre AggregateError est décrit (name/message/code), mais
// son propre .errors n'est jamais déplié - pas de .errors-dans-.errors.
function extractFlatFields(value: unknown, seen: Set<unknown>, allowNestedErrors: boolean): ErrorCauseInfo {
  if (typeof value !== 'object' || value === null) return {}
  if (seen.has(value)) return {}
  seen.add(value)

  const obj = value as Record<string, unknown>
  const info: ErrorCauseInfo = {}

  if (typeof obj['name'] === 'string') info.name = obj['name']
  if (typeof obj['message'] === 'string') info.message = truncateMessage(obj['message'])
  if (typeof obj['code'] === 'string') info.code = obj['code']
  if (typeof obj['syscall'] === 'string') info.syscall = obj['syscall']
  if (typeof obj['address'] === 'string') info.address = obj['address']
  if (typeof obj['port'] === 'number') info.port = obj['port']
  if (typeof obj['hostname'] === 'string') info.hostname = obj['hostname']

  if (allowNestedErrors && Array.isArray(obj['errors'])) {
    info.errors = (obj['errors'] as unknown[])
      .slice(0, MAX_AGGREGATE_ERRORS)
      .map(e => extractFlatFields(e, seen, false))
  }

  return info
}

// Aplatit la chaîne err → err.cause → err.cause.cause → ... en champs plats sûrs pour un
// logger (jamais l'objet lui-même). Profondeur bornée + garde anti-cycle : rien n'empêche
// un .cause de boucler, et une chaîne non bornée gonflerait les logs sans fin.
export function describeError(err: unknown, maxDepth = MAX_DEPTH): ErrorCauseInfo[] {
  const chain: ErrorCauseInfo[] = []
  const seen = new Set<unknown>()
  let current: unknown = err

  // La condition de boucle exige un objet - une cause non-objet (string, number...) arrête
  // la chaîne immédiatement, sans ajouter d'entrée vide pour elle.
  while (typeof current === 'object' && current !== null && chain.length < maxDepth) {
    if (seen.has(current)) break

    // Un seul niveau de .errors par maillon de la chaîne .cause.
    chain.push(extractFlatFields(current, seen, true))
    current = (current as Record<string, unknown>)['cause']
  }

  return chain
}
