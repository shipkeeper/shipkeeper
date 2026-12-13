import { z } from 'zod'

// Origine d'une réponse d'erreur HTTP reçue en appelant Portainer (conception B, §3.3) : c'est elle qui dit si
// un PUT de redéploiement a échoué dans Portainer, jamais le code seul (un proxy ou Cloudflare répond aussi 500,
// 502, 52x pendant que Portainer déploie).
//
// Forme exacte d'un corps d'erreur Portainer, identique de 2.27.0 à 2.45.2 (pkg/libhttp/error/error.go,
// writeErrorResponse) : en-tête Content-Type: application/json, corps
//   {"message": "<texte>", "details": "<texte>"}
// écrit par errorResponse { Message `json:"message,omitempty"`; Details `json:"details,omitempty"` }. details
// vaut capitalize(err.Error()), err étant reconstruit depuis message quand il manque : il n'est vide que si
// message l'est. Est donc « de Portainer » : un Content-Type application/json (paramètres comme charset ignorés)
// ET un objet JSON n'ayant que ces deux clés, message chaîne non vide, details chaîne s'il est présent.
// Tout le reste (page HTML, texte brut, corps vide, JSON d'une autre forme, autre Content-Type) vient d'un
// intermédiaire. Limite assumée : un intermédiaire qui imiterait exactement cette forme passerait pour Portainer.
const portainerErrorBodySchema = z.object({
  message: z.string().min(1),
  details: z.string().optional(),
}).strict()

export function isPortainerErrorBody(contentType: string | null, rawBody: string): boolean {
  const mediaType = (contentType ?? '').split(';')[0]?.trim().toLowerCase()
  if (mediaType !== 'application/json') return false
  let parsed: unknown
  try {
    parsed = JSON.parse(rawBody)
  } catch {
    return false
  }
  return portainerErrorBodySchema.safeParse(parsed).success
}

// Erreur HTTP d'un appel à Portainer (401 compris). Message inchangé (PORTAINER_AUTH_FAILED,
// PORTAINER_HTTP_ERROR_<status>), lu tel quel par les appelants. Le corps de la réponse n'y est jamais attaché.
export class PortainerHttpError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly fromPortainer: boolean,
  ) {
    super(message)
    this.name = 'PortainerHttpError'
  }
}

// Réponse 2xx au PUT de redéploiement dont le corps est illisible : le PUT a été accepté, son mode n'est pas établi.
export class RedeployResponseUnreadableError extends Error {
  constructor(stackId: number) {
    super(`Unreadable response from Portainer to the redeploy of stack ${stackId.toString()}`)
    this.name = 'RedeployResponseUnreadableError'
  }
}
