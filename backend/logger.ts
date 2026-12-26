import pino from 'pino'

// Exporté pour que logger.test.ts vérifie la liste réellement appliquée, pas une copie.
// Un joker `*.x` ne couvre qu'un niveau sous la racine : les jetons de session sont donc aussi listés à la racine.
export const REDACT_PATHS = [
  'req.headers["x-api-key"]',
  'req.headers["authorization"]',
  'req.headers["x-proxy-auth-secret"]',
  // Cookies de session (access_token, refresh_token, backend/routes/auth.ts) : en-tête reçu et en-tête envoyé.
  'req.headers.cookie',
  'res.headers["set-cookie"]',
  '*.apiKey',
  '*.api_key',
  '*.token',
  '*.password',
  '*.secret',
  '*.cookie',
  '*.cookies',
  '*.access_token',
  '*.refresh_token',
  'cookie',
  'cookies',
  'access_token',
  'refresh_token',
]

export const logger = pino({
  level: process.env.LOG_LEVEL ?? 'info',
  redact: {
    paths: REDACT_PATHS,
    censor: '[REDACTED]',
  },
  ...(process.env.NODE_ENV !== 'production' && {
    transport: {
      target: 'pino-pretty',
      options: { colorize: true },
    },
  }),
})
