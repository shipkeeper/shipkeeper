import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { load } from 'js-yaml'

// docker-compose.yml du dépôt, tel que Docker Compose le résout (V1, T8) : chaque entrée
// KEY=${VAR:-défaut} reçoit la variable de l'hôte, ou le défaut (chaîne vide pour ${VAR:-}). Une variable absente
// du compose n'atteint jamais le conteneur, même définie sur l'hôte. Le résultat passe par le vrai env.ts.

const compose = load(readFileSync(join(__dirname, '../../docker-compose.yml'), 'utf-8')) as {
  services: { shipkeeper: { environment: string[] } }
}
const entries = compose.services.shipkeeper.environment

const SUBSTITUTION = /^([A-Z0-9_]+)=(?:\$\{([A-Z0-9_]+)(?::-(.*))?\}|(.*))$/

function containerEnv(host: Record<string, string>): Record<string, string> {
  const result: Record<string, string> = {}
  for (const entry of entries) {
    const m = SUBSTITUTION.exec(entry)
    if (!m) throw new Error(`entrée de compose illisible : ${entry}`)
    const [, key, variable, fallback, literal] = m
    if (key === undefined) continue
    result[key] = variable === undefined ? literal ?? '' : host[variable] ?? fallback ?? ''
  }
  return result
}

// Variables obligatoires seules, comme une installation neuve.
const REQUIRED = {
  PORTAINER_URL: 'http://portainer:9000',
  PORTAINER_API_KEY: 'ptr_test',
  SHIPKEEPER_STACK_NAME: 'shipkeeper',
  EXCLUDED_STACKS: 'portainer',
  AUTH_SECRET: 'a'.repeat(64),
}

describe('docker-compose.yml : variables transmises au conteneur (T8)', () => {
  const originalEnv = process.env

  beforeEach(() => {
    vi.resetModules()
  })

  afterEach(() => {
    process.env = originalEnv
    vi.restoreAllMocks()
  })

  async function boot(host: Record<string, string>) {
    process.env = containerEnv(host)
    const writeSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    vi.spyOn(process, 'exit').mockImplementation((): never => {
      throw new Error(`process.exit: ${writeSpy.mock.calls.map(c => String(c[0])).join('')}`)
    })
    return (await import('../config/env')).env
  }

  it.each(['AUTH_PROXY_SECRET', 'AUTH_PROXY_TRUSTED_IPS', 'SETUP_TOKEN_TTL_SECONDS'])('%s est transmis en ${VAR:-}, sans valeur par défaut dans le compose', key => {
    expect(entries).toContain(`${key}=\${${key}:-}`)
  })

  it('variables obligatoires seules : démarrage, jeton d\'installation de 900 s (défini dans env.ts seulement)', async () => {
    const env = await boot(REQUIRED)
    expect(env.SETUP_TOKEN_TTL_SECONDS).toBe(900)
    expect(env.AUTH_PROXY_ENABLED).toBe(false)
    expect(env.trustedIpRanges).toEqual([])
  })

  it('SETUP_TOKEN_TTL_SECONDS vide vaut 900, une valeur explicite est reprise', async () => {
    expect((await boot({ ...REQUIRED, SETUP_TOKEN_TTL_SECONDS: '' })).SETUP_TOKEN_TTL_SECONDS).toBe(900)
    vi.resetModules()
    expect((await boot({ ...REQUIRED, SETUP_TOKEN_TTL_SECONDS: '600' })).SETUP_TOKEN_TTL_SECONDS).toBe(600)
  })

  it('authentification par proxy avec le compose par défaut : secret et allowlist de l\'hôte transmis', async () => {
    const env = await boot({ ...REQUIRED, AUTH_PROXY_ENABLED: 'true', AUTH_PROXY_SECRET: 'p'.repeat(64), AUTH_PROXY_TRUSTED_IPS: '172.16.0.0/12' })
    expect(env.AUTH_PROXY_ENABLED).toBe(true)
    expect(env.AUTH_PROXY_SECRET).toBe('p'.repeat(64))
    expect(env.trustedIpRanges).toHaveLength(1)
  })

  it('authentification par proxy sans secret : refus E015, comme avant', async () => {
    await expect(boot({ ...REQUIRED, AUTH_PROXY_ENABLED: 'true' })).rejects.toThrow(/AUTH_PROXY_SECRET is required.*e015/)
  })
})

describe('Airflow et LLM retirés du compose et de .env.example (T11)', () => {
  const example = readFileSync(join(__dirname, '../../.env.example'), 'utf-8')

  it.each(['AIRFLOW_', 'LLM_'])('%s* absent du compose', prefix => {
    expect(entries.filter(e => e.startsWith(prefix))).toEqual([])
  })

  it.each(['AIRFLOW', 'LLM_', 'Airflow', 'LLM'])('%s absent de .env.example', word => {
    expect(example).not.toContain(word)
  })
})

describe('anglais par défaut sans DEFAULT_LANGUAGE (T12)', () => {
  const originalEnv = process.env

  afterEach(() => {
    process.env = originalEnv
    vi.restoreAllMocks()
  })

  it('compose : DEFAULT_LANGUAGE transmis en ${VAR:-}, sans langue imposée', () => {
    expect(entries).toContain('DEFAULT_LANGUAGE=${DEFAULT_LANGUAGE:-}')
  })

  it('.env.example : DEFAULT_LANGUAGE vide', () => {
    const example = readFileSync(join(__dirname, '../../.env.example'), 'utf-8')
    expect(example).toMatch(/^DEFAULT_LANGUAGE=$/m)
  })

  it('installation neuve avec le compose : langue en, notifications en anglais', async () => {
    vi.resetModules()
    process.env = containerEnv(REQUIRED)
    const { env } = await import('../config/env')
    const { NOTIFICATION_TEXTS } = await import('../i18n/notifications')

    expect(env.DEFAULT_LANGUAGE).toBe('en')
    // Même sélection que services/ntfy.ts (texts()).
    expect(NOTIFICATION_TEXTS[env.DEFAULT_LANGUAGE].deploySuccessTitle).toBe('ShipKeeper - Stack anchored')
  })
})

describe('docker-compose.yml : durcissement du conteneur', () => {
  const service = (load(readFileSync(join(__dirname, '../../docker-compose.yml'), 'utf-8')) as {
    services: { shipkeeper: { security_opt?: unknown } }
  }).services.shipkeeper

  it('security_opt no-new-privileges:true (aucune élévation de privilèges, l\'entrypoint démarre déjà en root)', () => {
    expect(service.security_opt).toEqual(['no-new-privileges:true'])
  })
})
