import { z } from 'zod'
import ipaddr from 'ipaddr.js'
import { errorRef, type ErrorCode } from '../errors/catalog'

const CHANGE_ME = /CHANGE_ME/
// Longueur de openssl rand -hex 32 (256 bits). La valeur n'est jamais citée, seulement sa longueur.
const AUTH_SECRET_MIN_LENGTH = 64
const NTFY_TOPIC_PATTERN = /^[-_A-Za-z0-9]{1,64}$/

function fatal(message: string): never {
  process.stderr.write(`[FATAL] ${message}\n`)
  process.exit(1)
}

function checkPlaceholder(key: string, value: string) {
  if (CHANGE_ME.test(value)) {
    fatal(
      `${key} contains a placeholder value. Update the variable in your ` +
        `.env file or in your docker-compose environment section, then redeploy. ${errorRef('E007')}`
    )
  }
}

const rawEnvSchema = z.object({
  // Portainer - API_KEY validated here but consumed directly in portainer.ts
  PORTAINER_URL: z.string().url('PORTAINER_URL must be a valid URL'),
  PORTAINER_API_KEY: z.string().min(1, 'PORTAINER_API_KEY is required'),

  // ShipKeeper identity
  SHIPKEEPER_STACK_NAME: z.string().min(1, 'SHIPKEEPER_STACK_NAME is required'),
  EXCLUDED_STACKS: z.string().min(1, 'EXCLUDED_STACKS is required'),

  // Auth
  AUTH_SECRET: z.string().superRefine((v, ctx) => {
    if (v.length < AUTH_SECRET_MIN_LENGTH) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `must be at least ${AUTH_SECRET_MIN_LENGTH.toString()} characters (got ${v.length.toString()}). Generate one with: openssl rand -hex 32`,
      })
    }
  }),
  AUTH_ACCESS_TOKEN_TTL: z.coerce.number().positive().default(900),
  AUTH_REFRESH_TOKEN_TTL: z.coerce.number().positive().default(28800),
  AUTH_PROXY_ENABLED: z
    .string()
    .default('false')
    .transform(v => v === 'true'),
  AUTH_PROXY_HEADER: z.string().default('Remote-User'),
  AUTH_PROXY_SECRET: z.preprocess(
    v => (v === '' ? undefined : v),
    z.string().min(32, 'AUTH_PROXY_SECRET must be at least 32 hex characters (128 bits)').optional()
  ),
  AUTH_PROXY_TRUSTED_IPS: z.preprocess(v => (v === '' ? undefined : v), z.string().optional()),
  // Vide (compose par défaut, ${SETUP_TOKEN_TTL_SECONDS:-}) = absente : 900 s, défini ici seulement.
  SETUP_TOKEN_TTL_SECONDS: z.preprocess(v => (v === '' ? undefined : v), z.coerce.number().positive().default(900)),
  // Left as string | undefined here (not transformed to boolean) so the code below can
  // distinguish "absent, default applied" from "explicitly set to false" - a plain
  // .transform(v => v === 'true') would collapse both to the same final value and make
  // that distinction unrecoverable after parsing.
  EXTERNAL_TLS_ENABLED: z.preprocess(v => (v === '' ? undefined : v), z.enum(['true', 'false']).optional()),

  // Docker Hub - empty string treated as not configured
  DOCKERHUB_USERNAME: z.preprocess(v => (v === '' ? undefined : v), z.string().optional()),
  DOCKERHUB_TOKEN: z.preprocess(v => (v === '' ? undefined : v), z.string().optional()),

  // LLM - empty string treated as not configured. Retiré de la V1 (T11) : une valeur invalide laissée par une
  // ancienne installation est ignorée, jamais un arrêt.
  LLM_PLATFORM: z.preprocess(
    v => (v === '' || v === undefined ? undefined : v),
    z.enum(['ollama', 'openai', 'anthropic']).optional()
  ).catch(undefined),
  LLM_URL: z.preprocess(v => (v === '' ? undefined : v), z.string().url().optional()).catch(undefined),
  LLM_API_KEY: z.preprocess(v => (v === '' ? undefined : v), z.string().optional()),
  LLM_MODEL: z.preprocess(v => (v === '' ? undefined : v), z.string().optional()),

  // ntfy - empty string treated as not configured
  NTFY_URL: z.preprocess(v => (v === '' ? undefined : v), z.string().url().optional()),
  // Same rule as the ntfy server's topic paths (server/server.go topicPathRegex) - a topic it
  // would reject is caught here at startup instead of failing silently on every send.
  NTFY_TOPIC: z.preprocess(
    v => (v === '' ? undefined : v),
    z
      .string()
      .regex(
        NTFY_TOPIC_PATTERN,
        'NTFY_TOPIC must be 1 to 64 characters, letters, digits, "-" or "_" only (ntfy topic rule)'
      )
      .optional()
  ),
  // Optional access token - only needs write permission on NTFY_TOPIC.
  NTFY_TOKEN: z.preprocess(v => (v === '' ? undefined : v), z.string().optional()),

  // Airflow - empty string treated as not configured. Retiré de la V1 (T11) : valeur invalide ignorée.
  AIRFLOW_URL: z.preprocess(v => (v === '' ? undefined : v), z.string().url().optional()).catch(undefined),
  AIRFLOW_TOKEN: z.preprocess(v => (v === '' ? undefined : v), z.string().optional()),

  // Scheduling
  CRON_SCHEDULE: z.string().default('0 23 * * 0'),
  DEPLOY_TIMEOUT_SECONDS: z.coerce.number().positive().default(180),
  MAX_CONCURRENT_DEPLOYS_PER_ENV: z.coerce.number().positive().default(2),
  STALE_RETRY_MAX_ATTEMPTS: z.coerce.number().int().positive().default(12),

  // Database
  DB_PATH: z.string().default('./data/shipkeeper.db'),
  DB_BACKUP_BEFORE_MIGRATE: z
    .string()
    .default('true')
    .transform(v => v === 'true'),
  DB_BACKUP_RETENTION: z.coerce.number().positive().default(10),

  // Logs
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  LOG_RETENTION_DAYS: z.coerce.number().positive().default(90),
  LOG_PURGE_TIME: z.string().default('03:00'),

  // Network - empty string treated as not configured
  ALLOWED_ORIGINS: z.preprocess(v => (v === '' ? undefined : v), z.string().optional()),

  // App
  NODE_ENV: z.enum(['development', 'production', 'test']).default('production'),
  PORT: z.coerce.number().positive().default(3000),
  // Anglais par défaut (V1, T12) ; vide (compose, ${DEFAULT_LANGUAGE:-}) = absente.
  DEFAULT_LANGUAGE: z.preprocess(v => (v === '' ? undefined : v), z.enum(['fr', 'en']).default('en')),
  // Version de l'image, injectée au build (Dockerfile, ARG SHIPKEEPER_VERSION, depuis le tag dans release.yml) ; jamais
  // saisie à la main. dev hors image publiée, ou un SHA court passé en --build-arg. Une valeur d'une autre forme est
  // remplacée par dev, jamais affichée : la variable est purement informative, elle n'empêche pas le démarrage (WARN,
  // voir SHIPKEEPER_VERSION_INVALID plus bas).
  SHIPKEEPER_VERSION: z
    .preprocess(v => (v === '' ? undefined : v), z.string().regex(/^(dev|[0-9a-f]{7,40}|\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?)$/).default('dev'))
    .catch('dev'),
})

const ENV_VAR_ERROR_CODES: Partial<Record<string, ErrorCode>> = {
  SHIPKEEPER_STACK_NAME: 'E004',
  EXCLUDED_STACKS: 'E005',
  AUTH_SECRET: 'E006',
  AUTH_PROXY_SECRET: 'E015',
}

const parsed = rawEnvSchema.safeParse(process.env)

if (!parsed.success) {
  const issues = parsed.error.issues
    .map(i => {
      const key = i.path.join('.')
      const code = ENV_VAR_ERROR_CODES[key]
      const reference = code ? ` ${errorRef(code)}` : ''
      return `  - ${key}: ${i.message}${reference}`
    })
    .join('\n')
  fatal(
    `Environment validation failed:\n${issues}\n` +
      `Update the corresponding variable(s) in your .env file or ` +
      `docker-compose environment section, then redeploy.`
  )
}

const raw = parsed.data

// PORTAINER_MIN_VERSION n'est plus lue : le seuil de compatibilité est intégré au code
// (backend/services/portainerCompatibility.ts). Encore définie (ancien docker-compose ou .env) :
// simple WARN au démarrage (backend/index.ts), jamais un fatal. Vide = non définie.
const portainerMinVersionIgnored = Boolean(process.env['PORTAINER_MIN_VERSION'])

// SHIPKEEPER_VERSION définie mais d'une forme inattendue : le schéma l'a remplacée par dev. Signalé par un WARN au
// démarrage (backend/index.ts), sans la valeur. Vide = non définie.
const rawShipkeeperVersion = process.env['SHIPKEEPER_VERSION']
const shipkeeperVersionInvalid = Boolean(rawShipkeeperVersion) && rawShipkeeperVersion !== raw.SHIPKEEPER_VERSION

// Placeholder detection on required fields
checkPlaceholder('PORTAINER_URL', raw.PORTAINER_URL)
checkPlaceholder('PORTAINER_API_KEY', raw.PORTAINER_API_KEY)
checkPlaceholder('SHIPKEEPER_STACK_NAME', raw.SHIPKEEPER_STACK_NAME)
checkPlaceholder('EXCLUDED_STACKS', raw.EXCLUDED_STACKS)
checkPlaceholder('AUTH_SECRET', raw.AUTH_SECRET)

// Parsed once here (boot time), exported as `excludedStacks` below and consumed as an
// array by every reader (this cross-field check, backend/routes/stacks.ts) - same
// "parse once, never re-split the raw string" convention as trustedIpRanges further down.
//
// Comparaison sensible à la casse, volontairement. Docker Compose impose des noms de
// projet en minuscules strictes depuis v2.17.3 (rejet à la création) - un nom de stack
// réel ne peut donc jamais contenir de majuscule. Pas de .toLowerCase() ici : ajouter
// cette normalisation serait gérer un cas que Docker rend impossible.
const excludedStacks = raw.EXCLUDED_STACKS.split(',').map(s => s.trim())

// Cross-field check: SHIPKEEPER_STACK_NAME must never appear in EXCLUDED_STACKS -
// ShipKeeper's own stack is handled by the dedicated auto-update mechanism (section 6),
// not by the generic exclusion list.
if (excludedStacks.includes(raw.SHIPKEEPER_STACK_NAME)) {
  fatal(
    `SHIPKEEPER_STACK_NAME ne peut pas figurer dans EXCLUDED_STACKS - ShipKeeper gère sa ` +
      `propre stack via un mécanisme dédié (voir section 6, auto-update). ` +
      `Retirez-le de EXCLUDED_STACKS. ${errorRef('E017')}`
  )
}

// Auth proxy mode: AUTH_PROXY_SECRET is required as soon as AUTH_PROXY_ENABLED=true -
// this is a conditional check, deliberately NOT enforced when the proxy mode is disabled.
if (raw.AUTH_PROXY_ENABLED) {
  if (!raw.AUTH_PROXY_SECRET) {
    fatal(
      `AUTH_PROXY_SECRET is required when AUTH_PROXY_ENABLED=true. ` +
        `Generate one with openssl rand -hex 32 and set it in your .env file or ` +
        `docker-compose environment section, then redeploy. ${errorRef('E015')}`
    )
  }
  checkPlaceholder('AUTH_PROXY_SECRET', raw.AUTH_PROXY_SECRET)
}

// CIDR parsing done once here (boot time), not per-request in the middleware:
// a malformed entry must FATAL before ShipKeeper accepts any traffic, never be
// silently skipped. A trailing comma or stray whitespace is tolerated (filtered
// out below), a genuinely invalid CIDR entry is not.
const trustedIpEntries = raw.AUTH_PROXY_TRUSTED_IPS
  ? raw.AUTH_PROXY_TRUSTED_IPS.split(',')
      .map(s => s.trim())
      .filter(s => s.length > 0)
  : []

// AUTH_PROXY_TRUSTED_IPS was provided (not undefined/empty-string, already normalized by the
// Zod preprocess above) but every entry was a separator/whitespace (e.g. "," or "  ,  ") -
// after filtering, zero entries remain. Without this check, trustedIpRanges would end up []
// exactly as if the variable had never been set, and isSourceIpTrusted() would silently accept
// any source IP - an admin who believes they restricted access would be entirely unrestricted,
// with no fatal() and no log. Distinguished explicitly from "variable absent" (raw.AUTH_PROXY_TRUSTED_IPS
// === undefined), which legitimately means "no allowlist configured".
if (raw.AUTH_PROXY_TRUSTED_IPS !== undefined && trustedIpEntries.length === 0) {
  fatal(
    `AUTH_PROXY_TRUSTED_IPS is set but contains no valid entries after parsing ` +
      `(only separators/whitespace). Remove the variable entirely to disable the IP ` +
      `allowlist, or provide at least one valid CIDR entry. ${errorRef('E016')}`
  )
}

const trustedIpRanges: [ipaddr.IPv4 | ipaddr.IPv6, number][] = trustedIpEntries.map(entry => {
  try {
    return ipaddr.parseCIDR(entry)
  } catch {
    return fatal(
      `AUTH_PROXY_TRUSTED_IPS contains an invalid CIDR entry: "${entry}". ` +
        `Each entry must be a valid CIDR range (e.g. 127.0.0.1/32, 172.16.0.0/12), ` +
        `including for a single IP (/32 for IPv4, /128 for IPv6). ${errorRef('E016')}`
    )
  }
})

// EXTERNAL_TLS_ENABLED: whether it was explicitly set (true or false, either counts) is
// exported separately as EXTERNAL_TLS_ENABLED_EXPLICIT - the frontend uses it to warn
// Operator/Admin at login that the cookie Secure flag is running on its unconfigured default,
// regardless of what that default resolves to. Default (absent) is `false`: the safest choice
// for the documented homelab default (HTTP direct, no reverse proxy) - a wrongly-`true` default
// would silently break authentication over plain HTTP (and, via the CSP/HSTS headers this flag
// also now drives, break static asset loading - see backend/middleware/security.ts), whereas a
// wrongly-`false` default on an HTTPS deployment only drops those protections, which is visible
// and fixable by setting the variable.
const externalTlsEnabledExplicit = raw.EXTERNAL_TLS_ENABLED !== undefined
const externalTlsEnabled = raw.EXTERNAL_TLS_ENABLED === 'true'

// Export config WITHOUT PORTAINER_API_KEY - consumed directly in portainer.ts.
// AUTH_PROXY_TRUSTED_IPS (raw CSV string) is replaced by trustedIpRanges (already
// parsed), and EXCLUDED_STACKS (raw CSV string) is replaced by excludedStacks (already
// parsed) - consumers must use the parsed form, never re-parse the string.
// EXTERNAL_TLS_ENABLED (raw string | undefined) is replaced by the two booleans computed above.
const {
  PORTAINER_API_KEY: _,
  AUTH_PROXY_TRUSTED_IPS: __,
  EXTERNAL_TLS_ENABLED: ___,
  EXCLUDED_STACKS: ____,
  ...exportedConfig
} = raw

export const env = {
  ...exportedConfig,
  excludedStacks,
  trustedIpRanges,
  EXTERNAL_TLS_ENABLED: externalTlsEnabled,
  EXTERNAL_TLS_ENABLED_EXPLICIT: externalTlsEnabledExplicit,
  PORTAINER_MIN_VERSION_IGNORED: portainerMinVersionIgnored,
  SHIPKEEPER_VERSION_INVALID: shipkeeperVersionInvalid,
}
export type Env = typeof env

// Both credentials are required together for Docker Hub authenticated pulls (registry.ts) -
// shared so the startup WARN (index.ts) and the health status check (services/dockerhubStatus.ts)
// can't drift out of sync on what "configured" means. Type guard so callers get both values
// narrowed to string without re-checking them.
export function isDockerhubConfigured<E extends Pick<Env, 'DOCKERHUB_USERNAME' | 'DOCKERHUB_TOKEN'>>(
  e: E
): e is E & { DOCKERHUB_USERNAME: string; DOCKERHUB_TOKEN: string } {
  return Boolean(e.DOCKERHUB_USERNAME && e.DOCKERHUB_TOKEN)
}

// ntfy needs both the server and the topic (services/ntfy.ts) - same sharing rationale as above.
export function isNtfyConfigured<E extends Pick<Env, 'NTFY_URL' | 'NTFY_TOPIC'>>(
  e: E
): e is E & { NTFY_URL: string; NTFY_TOPIC: string } {
  return Boolean(e.NTFY_URL && e.NTFY_TOPIC)
}
