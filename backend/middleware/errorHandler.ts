import type { ErrorRequestHandler } from 'express'
import { logger } from '../logger'
import { describeError } from '../lib/describeError'

// Dernier middleware de createApp(). Sans lui, le gestionnaire par défaut d'Express (finalhandler) écrit err.stack en
// console (stderr, donc docker logs), hors de Pino et de sa redaction : pour un corps JSON mal formé, le message de
// V8 cite le texte fautif, mot de passe compris (« Unexpected token 'C', ..."password":CanaryPass"... »).

// Erreurs de l'analyseur de corps : body-parser 1.20 (lib/read.js, lib/types/*.js) et raw-body 2.5 les créent par
// http-errors avec un champ `type` à préfixe fixe et un statut :
//   entity.parse.failed 400, entity.verify.failed 403, entity.too.large 413,
//   charset.unsupported 415, encoding.unsupported 415,
//   request.aborted 400, request.size.invalid 400,
//   parameters.too.many 413, querystring.parse.rangeError 400 (urlencoded, non monté aujourd'hui),
//   stream.encoding.set 500, stream.not.readable 500 (défaut du serveur, pas du client).
// Statut d'origine gardé ; journal limité au type et au statut, jamais err.message, err.body ni la pile.
const BODY_PARSER_TYPE_PATTERN = /^(entity|charset|encoding|request|parameters|querystring|stream)\./

interface BodyParserError {
  type: string
  status: number
}

function asBodyParserError(err: unknown): BodyParserError | null {
  if (typeof err !== 'object' || err === null || !('type' in err)) return null
  const { type } = err
  if (typeof type !== 'string' || !BODY_PARSER_TYPE_PATTERN.test(type)) return null
  const status = 'status' in err ? err.status : undefined
  // Statut absent ou hors 4xx/5xx (jamais vu dans body-parser) : 400, l'erreur reste attribuée à la requête.
  return { type, status: typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599 ? status : 400 }
}

function bodyErrorMessage(status: number): string {
  if (status >= 500) return 'Internal server error'
  if (status === 413) return 'Request body too large'
  if (status === 415) return 'Unsupported request body encoding'
  return 'Invalid request body'
}

export const errorHandler: ErrorRequestHandler = (err: unknown, req, res, _next) => {
  const bodyError = asBodyParserError(err)
  if (bodyError !== null) {
    const { type, status } = bodyError
    if (status >= 500) logger.error({ type, status }, 'Request body rejected')
    else logger.warn({ type, status }, 'Request body rejected')
    if (res.headersSent) {
      req.socket.destroy()
      return
    }
    res.status(status).json({ error: bodyErrorMessage(status) })
    return
  }

  // Autres erreurs : chaîne de causes en champs sûrs (describeError), chemin sans query string, jamais le corps.
  logger.error({ method: req.method, path: req.path, cause: describeError(err) }, 'Unhandled request error')
  if (res.headersSent) {
    // Réponse déjà partie : seule issue, couper la connexion (ce que fait finalhandler dans ce cas).
    req.socket.destroy()
    return
  }
  res.status(500).json({ error: 'Internal server error' })
}
