import { describe, it, expect } from 'vitest'
import { isPortainerErrorBody } from '../../lib/portainerHttpError'

// fromPortainer (conception B, §3.3) : seule la forme exacte d'un corps d'erreur Portainer (pkg/libhttp/error,
// writeErrorResponse, identique de 2.27.0 à 2.45.2) compte comme venant de Portainer ; tout le reste vient d'un
// intermédiaire.

const JSON_TYPE = 'application/json'

describe('isPortainerErrorBody : réponses de Portainer', () => {
  it.each<[string, string | null, string]>([
    ['message et details (500 d\'un déploiement synchrone en échec)', JSON_TYPE, '{"message":"Unable to deploy stack","details":"Failed to pull images"}'],
    ['409 d\'un déploiement en cours', JSON_TYPE, '{"message":"Unable to update stack","details":"Stack is already being deployed"}'],
    ['message seul (details omis, omitempty)', JSON_TYPE, '{"message":"Unauthorized"}'],
    ['Content-Type avec charset', 'application/json; charset=utf-8', '{"message":"Unauthorized","details":"Unauthorized"}'],
    ['Content-Type en majuscules', 'Application/JSON', '{"message":"m","details":"d"}'],
    ['espaces autour du corps', JSON_TYPE, '  {"message":"m","details":"d"}\n'],
  ])('%s', (_label, contentType, body) => {
    expect(isPortainerErrorBody(contentType, body)).toBe(true)
  })
})

describe('isPortainerErrorBody : intermédiaires (proxy, Cloudflare, page d\'erreur)', () => {
  it.each<[string, string | null, string]>([
    ['page HTML d\'un proxy (502 de nginx)', 'text/html', '<html><head><title>502 Bad Gateway</title></head></html>'],
    ['page HTML de Cloudflare (522), même avec un Content-Type JSON', JSON_TYPE, '<!DOCTYPE html><title>Connection timed out | 522</title>'],
    ['texte brut (Traefik « Bad Gateway »)', 'text/plain; charset=utf-8', 'Bad Gateway'],
    ['corps vide (Caddy)', null, ''],
    ['corps vide avec Content-Type JSON', JSON_TYPE, ''],
    ['corps Portainer sans Content-Type', null, '{"message":"Unable to deploy stack","details":"x"}'],
    ['corps Portainer avec un Content-Type texte', 'text/plain', '{"message":"Unable to deploy stack","details":"x"}'],
    ['application/problem+json', 'application/problem+json', '{"message":"m","details":"d"}'],
    ['JSON d\'une autre forme (clé error)', JSON_TYPE, '{"error":"upstream timeout"}'],
    ['clé en plus des deux de Portainer', JSON_TYPE, '{"message":"m","details":"d","code":502}'],
    ['message vide', JSON_TYPE, '{"message":"","details":"d"}'],
    ['details seul', JSON_TYPE, '{"details":"d"}'],
    ['objet vide', JSON_TYPE, '{}'],
    ['message non textuel', JSON_TYPE, '{"message":502}'],
    ['details non textuel', JSON_TYPE, '{"message":"m","details":{"x":1}}'],
    ['tableau', JSON_TYPE, '[{"message":"m"}]'],
    ['chaîne JSON', JSON_TYPE, '"Bad Gateway"'],
    ['null', JSON_TYPE, 'null'],
    ['JSON invalide', JSON_TYPE, '{"message":"m"'],
  ])('%s', (_label, contentType, body) => {
    expect(isPortainerErrorBody(contentType, body)).toBe(false)
  })
})
