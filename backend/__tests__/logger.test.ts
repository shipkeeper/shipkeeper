import { describe, it, expect } from 'vitest'
import pino from 'pino'
import { Writable } from 'stream'
import { REDACT_PATHS } from '../logger'

function createTestLogger() {
  const lines: string[] = []
  const stream = new Writable({
    write(chunk: Buffer, _enc: BufferEncoding, cb: () => void) {
      lines.push(chunk.toString())
      cb()
    },
  })
  const logger = pino(
    { level: 'debug', redact: { paths: REDACT_PATHS, censor: '[REDACTED]' } },
    stream
  )
  return { logger, lines }
}

describe('logger - redaction', () => {
  it('PORTAINER_API_KEY (via api_key) → [REDACTED] dans les logs', () => {
    const { logger, lines } = createTestLogger()
    logger.info({ portainer: { api_key: 'super-secret-portainer-key' } }, 'test')

    const log = JSON.parse(lines[0]) as Record<string, Record<string, string>>
    expect(log.portainer.api_key).toBe('[REDACTED]')
    expect(lines[0]).not.toContain('super-secret-portainer-key')
  })

  it('champs sensibles imbriqués → [REDACTED]', () => {
    const { logger, lines } = createTestLogger()
    logger.info(
      {
        service: {
          apiKey: 'key-value',
          token: 'token-value',
          password: 'pass-value',
          secret: 'secret-value',
        },
      },
      'test'
    )

    const log = JSON.parse(lines[0]) as Record<string, Record<string, string>>
    expect(log.service.apiKey).toBe('[REDACTED]')
    expect(log.service.token).toBe('[REDACTED]')
    expect(log.service.password).toBe('[REDACTED]')
    expect(log.service.secret).toBe('[REDACTED]')
    expect(lines[0]).not.toContain('key-value')
    expect(lines[0]).not.toContain('token-value')
    expect(lines[0]).not.toContain('pass-value')
    expect(lines[0]).not.toContain('secret-value')
  })

  it('X-Proxy-Auth-Secret (AUTH_PROXY_ENABLED) → [REDACTED] dans les logs', () => {
    const { logger, lines } = createTestLogger()
    logger.info(
      { req: { headers: { 'x-proxy-auth-secret': 'super-secret-proxy-value' } } },
      'test'
    )

    const log = JSON.parse(lines[0]) as { req: { headers: Record<string, string> } }
    expect(log.req.headers['x-proxy-auth-secret']).toBe('[REDACTED]')
    expect(lines[0]).not.toContain('super-secret-proxy-value')
  })

  // Cookies de session : jamais en clair, ni dans l'en-tête reçu, ni dans l'en-tête envoyé, ni sous forme d'objet
  // (req.cookies de cookie-parser), à la racine comme un niveau en dessous.
  it.each([
    { label: 'en-tête Cookie de la requête', entry: { req: { headers: { cookie: 'access_token=canari-cookie-1; refresh_token=canari-cookie-2' } } } },
    { label: 'en-tête Set-Cookie de la réponse', entry: { res: { headers: { 'set-cookie': ['access_token=canari-cookie-1; HttpOnly'] } } } },
    { label: 'objet cookies (cookie-parser)', entry: { req: { cookies: { access_token: 'canari-cookie-1', refresh_token: 'canari-cookie-2' } } } },
    { label: 'jetons un niveau sous la racine', entry: { session: { access_token: 'canari-cookie-1', refresh_token: 'canari-cookie-2' } } },
    { label: 'jetons et cookie à la racine', entry: { access_token: 'canari-cookie-1', refresh_token: 'canari-cookie-2', cookie: 'canari-cookie-3' } },
  ])('$label → [REDACTED]', ({ entry }) => {
    const { logger, lines } = createTestLogger()
    logger.info(entry, 'test')

    expect(lines[0]).toContain('[REDACTED]')
    expect(lines[0]).not.toContain('canari-cookie')
  })
})
