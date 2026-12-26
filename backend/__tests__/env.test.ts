import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest'

const VALID_ENV = {
  PORTAINER_URL: 'http://portainer.test',
  PORTAINER_API_KEY: 'valid-api-key',
  SHIPKEEPER_STACK_NAME: 'shipkeeper',
  EXCLUDED_STACKS: 'portainer',
  // 64 caractères : minimum de AUTH_SECRET (T6), la longueur de openssl rand -hex 32.
  AUTH_SECRET: 'a'.repeat(64),
}

describe('env config', () => {
  const originalEnv = process.env

  beforeEach(() => {
    vi.resetModules()
    process.env = { ...originalEnv, ...VALID_ENV }
  })

  afterEach(() => {
    process.env = originalEnv
    vi.restoreAllMocks()
  })

  it('accepte une config valide sans erreur', async () => {
    const { env } = await (import('../config/env'))
    expect(env).toBeDefined()
    expect(env.PORTAINER_URL).toBe('http://portainer.test')
    expect(env.SHIPKEEPER_STACK_NAME).toBe('shipkeeper')
  })

  it('rejette AUTH_SECRET absent (trop court)', async () => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((): never => {
      throw new Error('process.exit called')
    })
    process.env.AUTH_SECRET = ''

    await expect(import('../config/env')).rejects.toThrow('process.exit called')
    expect(exitSpy).toHaveBeenCalledWith(1)
  })

  it('détecte CHANGE_ME → process.exit(1)', async () => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((): never => {
      throw new Error('process.exit called')
    })
    process.env.PORTAINER_API_KEY = 'CHANGE_ME_please'

    await expect(import('../config/env')).rejects.toThrow('process.exit called')
    expect(exitSpy).toHaveBeenCalledWith(1)
  })

  it('référence le code E004 quand SHIPKEEPER_STACK_NAME est absent', async () => {
    const writeSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    vi.spyOn(process, 'exit').mockImplementation((): never => {
      throw new Error('process.exit called')
    })
    delete process.env.SHIPKEEPER_STACK_NAME

    await expect(import('../config/env')).rejects.toThrow('process.exit called')
    const message = writeSpy.mock.calls[0][0] as string
    expect(message).toContain('SHIPKEEPER_STACK_NAME: Required (see docs/errors.md#e004)')
  })

  it('référence le code E005 quand EXCLUDED_STACKS est absent', async () => {
    const writeSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    vi.spyOn(process, 'exit').mockImplementation((): never => {
      throw new Error('process.exit called')
    })
    delete process.env.EXCLUDED_STACKS

    await expect(import('../config/env')).rejects.toThrow('process.exit called')
    const message = writeSpy.mock.calls[0][0] as string
    expect(message).toContain('EXCLUDED_STACKS: Required (see docs/errors.md#e005)')
  })

  it('anciennes variables Airflow et LLM, même invalides : démarrage normal, valeurs ignorées (T11)', async () => {
    process.env.AIRFLOW_URL = 'pas-une-url'
    process.env.AIRFLOW_TOKEN = 'jeton'
    process.env.LLM_PLATFORM = 'gemini'
    process.env.LLM_URL = 'pas-une-url'
    process.env.LLM_API_KEY = 'cle'
    process.env.LLM_MODEL = 'modele'

    const { env } = await import('../config/env')

    expect(env.AIRFLOW_URL).toBeUndefined()
    expect(env.LLM_PLATFORM).toBeUndefined()
    expect(env.LLM_URL).toBeUndefined()
  })

  it.each([
    { title: 'absente', value: undefined, expected: 'en' },
    { title: 'vide', value: '', expected: 'en' },
    { title: 'fr', value: 'fr', expected: 'fr' },
  ])('DEFAULT_LANGUAGE $title → $expected (anglais par défaut, T12)', async ({ value, expected }) => {
    if (value === undefined) delete process.env.DEFAULT_LANGUAGE
    else process.env.DEFAULT_LANGUAGE = value

    const { env } = await import('../config/env')
    expect(env.DEFAULT_LANGUAGE).toBe(expected)
  })

  it.each([
    { title: 'absente', value: undefined, expected: 'dev', invalid: false },
    { title: 'vide', value: '', expected: 'dev', invalid: false },
    { title: 'dev', value: 'dev', expected: 'dev', invalid: false },
    { title: 'semver', value: '1.0.2', expected: '1.0.2', invalid: false },
    { title: 'pré-version', value: '1.1.0-rc.1', expected: '1.1.0-rc.1', invalid: false },
    { title: 'SHA court', value: 'bc36285', expected: 'bc36285', invalid: false },
    { title: 'préfixée par v', value: 'v1.0.2', expected: 'dev', invalid: true },
    { title: 'latest', value: 'latest', expected: 'dev', invalid: true },
    { title: 'balise HTML', value: '<img src=x>', expected: 'dev', invalid: true },
    { title: 'SHA trop court', value: 'bc362', expected: 'dev', invalid: true },
  ])('SHIPKEEPER_VERSION $title → $expected, signalée invalide=$invalid (remplacée, jamais bloquante)', async ({ value, expected, invalid }) => {
    if (value === undefined) delete process.env.SHIPKEEPER_VERSION
    else process.env.SHIPKEEPER_VERSION = value

    const { env } = await import('../config/env')
    expect(env.SHIPKEEPER_VERSION).toBe(expected)
    expect(env.SHIPKEEPER_VERSION_INVALID).toBe(invalid)
    // La valeur refusée n'est reprise nulle part dans la configuration exportée.
    if (invalid && value !== undefined) expect(JSON.stringify(env)).not.toContain(value)
  })

  describe('AUTH_SECRET : 64 caractères minimum (T6)', () => {
    // Valeur reconnaissable : elle ne doit jamais apparaître dans le message.
    const SHORT = `S3CRET-${'x'.repeat(56)}`

    it('63 caractères → arrêt, message clair avec openssl rand -hex 32 et la longueur, jamais la valeur', async () => {
      expect(SHORT).toHaveLength(63)
      const writeSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
      vi.spyOn(process, 'exit').mockImplementation((): never => {
        throw new Error('process.exit called')
      })
      process.env.AUTH_SECRET = SHORT

      await expect(import('../config/env')).rejects.toThrow('process.exit called')
      const message = writeSpy.mock.calls.map(c => String(c[0])).join('')
      expect(message).toContain('AUTH_SECRET: must be at least 64 characters (got 63). Generate one with: openssl rand -hex 32 (see docs/errors.md#e006)')
      expect(message).not.toContain(SHORT)
      expect(message).not.toContain('S3CRET')
    })

    it('64 caractères → accepté', async () => {
      process.env.AUTH_SECRET = `${SHORT}y`
      const { env } = await import('../config/env')
      expect(env.AUTH_SECRET).toHaveLength(64)
    })

    it('placeholder du .env.example → arrêt, même message, valeur jamais citée', async () => {
      const writeSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
      vi.spyOn(process, 'exit').mockImplementation((): never => {
        throw new Error('process.exit called')
      })
      process.env.AUTH_SECRET = 'CHANGE_ME_generate_with_openssl_rand_hex_32'

      await expect(import('../config/env')).rejects.toThrow('process.exit called')
      const message = writeSpy.mock.calls.map(c => String(c[0])).join('')
      expect(message).toContain('openssl rand -hex 32')
      expect(message).not.toContain('CHANGE_ME_generate')
    })
  })

  it('référence le code E006 quand AUTH_SECRET est absent', async () => {
    const writeSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    vi.spyOn(process, 'exit').mockImplementation((): never => {
      throw new Error('process.exit called')
    })
    delete process.env.AUTH_SECRET

    await expect(import('../config/env')).rejects.toThrow('process.exit called')
    const message = writeSpy.mock.calls[0][0] as string
    expect(message).toContain('AUTH_SECRET: Required (see docs/errors.md#e006)')
  })

  it('référence le code E007 quand un placeholder CHANGE_ME est détecté', async () => {
    const writeSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    vi.spyOn(process, 'exit').mockImplementation((): never => {
      throw new Error('process.exit called')
    })
    process.env.PORTAINER_API_KEY = 'CHANGE_ME_please'

    await expect(import('../config/env')).rejects.toThrow('process.exit called')
    const message = writeSpy.mock.calls[0][0] as string
    expect(message).toContain('(see docs/errors.md#e007)')
  })

  it("n'ajoute pas de référence de code pour une variable obligatoire sans entrée dans la table", async () => {
    const writeSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    vi.spyOn(process, 'exit').mockImplementation((): never => {
      throw new Error('process.exit called')
    })
    delete process.env.PORTAINER_URL

    await expect(import('../config/env')).rejects.toThrow('process.exit called')
    const message = writeSpy.mock.calls[0][0] as string
    expect(message).toContain('PORTAINER_URL:')
    expect(message).not.toContain('see docs/errors.md#')
  })

  it('PORTAINER_API_KEY absent du module exporté', async () => {
    const { env } = await (import('../config/env'))
    expect('PORTAINER_API_KEY' in env).toBe(false)
  })

  it('traite les champs optionnels vides comme absents', async () => {
    process.env.DOCKERHUB_USERNAME = ''
    process.env.DOCKERHUB_TOKEN = ''
    process.env.LLM_PLATFORM = ''
    process.env.LLM_URL = ''
    process.env.LLM_API_KEY = ''
    process.env.LLM_MODEL = ''
    process.env.NTFY_URL = ''
    process.env.NTFY_TOPIC = ''
    process.env.NTFY_TOKEN = ''
    process.env.AIRFLOW_URL = ''
    process.env.AIRFLOW_TOKEN = ''

    const { env } = await (import('../config/env'))
    expect(env.DOCKERHUB_USERNAME).toBeUndefined()
    expect(env.LLM_PLATFORM).toBeUndefined()
    expect(env.NTFY_URL).toBeUndefined()
    expect(env.NTFY_TOPIC).toBeUndefined()
    expect(env.NTFY_TOKEN).toBeUndefined()
    expect(env.AIRFLOW_URL).toBeUndefined()
  })

  describe('NTFY_TOPIC - règle des topics ntfy ([-_A-Za-z0-9]{1,64})', () => {
    it.each(['alerts', 'shipkeeper-notifications', 'a_b-C9', 'x'.repeat(64)])('accepte %s', async topic => {
      process.env.NTFY_TOPIC = topic

      const { env } = await import('../config/env')
      expect(env.NTFY_TOPIC).toBe(topic)
    })

    it.each(['alerts/admin', 'mon topic', 'topic?x=1', 'été', 'x'.repeat(65)])(
      'refuse %s au démarrage avec un message explicite',
      async topic => {
        const writeSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
        vi.spyOn(process, 'exit').mockImplementation((): never => {
          throw new Error('process.exit called')
        })
        process.env.NTFY_TOPIC = topic

        await expect(import('../config/env')).rejects.toThrow('process.exit called')
        const message = writeSpy.mock.calls[0][0] as string
        expect(message).toContain(
          'NTFY_TOPIC: NTFY_TOPIC must be 1 to 64 characters, letters, digits, "-" or "_" only (ntfy topic rule)'
        )
      }
    )
  })

  it('accepte des champs optionnels renseignés', async () => {
    process.env.DOCKERHUB_USERNAME = 'myuser'
    process.env.DOCKERHUB_TOKEN = 'mytoken'
    process.env.AUTH_PROXY_ENABLED = 'true'
    process.env.AUTH_PROXY_SECRET = 'a'.repeat(64)
    process.env.DB_BACKUP_BEFORE_MIGRATE = 'true'
    process.env.LLM_PLATFORM = 'openai'
    process.env.LLM_URL = 'https://api.openai.com'
    process.env.LLM_API_KEY = 'sk-test'
    process.env.LLM_MODEL = 'gpt-4'
    process.env.NTFY_URL = 'https://ntfy.sh'
    process.env.NTFY_TOPIC = 'alerts'

    const { env } = await (import('../config/env'))
    expect(env.DOCKERHUB_USERNAME).toBe('myuser')
    expect(env.AUTH_PROXY_ENABLED).toBe(true)
    expect(env.DB_BACKUP_BEFORE_MIGRATE).toBe(true)
    expect(env.LLM_PLATFORM).toBe('openai')
    expect(env.NTFY_URL).toBe('https://ntfy.sh')
  })

  describe('AUTH_PROXY_ENABLED - vérification d\'origine (secret + allowlist IP)', () => {
    it('AUTH_PROXY_ENABLED=true sans AUTH_PROXY_SECRET → process.exit(1)', async () => {
      const exitSpy = vi.spyOn(process, 'exit').mockImplementation((): never => {
        throw new Error('process.exit called')
      })
      process.env.AUTH_PROXY_ENABLED = 'true'
      delete process.env.AUTH_PROXY_SECRET

      await expect(import('../config/env')).rejects.toThrow('process.exit called')
      expect(exitSpy).toHaveBeenCalledWith(1)
    })

    it('AUTH_PROXY_ENABLED=true avec AUTH_PROXY_SECRET=CHANGE_ME_... (placeholder non remplacé) → process.exit(1)', async () => {
      const writeSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
      vi.spyOn(process, 'exit').mockImplementation((): never => {
        throw new Error('process.exit called')
      })
      process.env.AUTH_PROXY_ENABLED = 'true'
      process.env.AUTH_PROXY_SECRET = 'CHANGE_ME_generate_with_openssl_rand_hex_32'

      await expect(import('../config/env')).rejects.toThrow('process.exit called')
      const message = writeSpy.mock.calls[0][0] as string
      expect(message).toContain('(see docs/errors.md#e007)')
    })

    it('AUTH_PROXY_ENABLED=false sans AUTH_PROXY_SECRET → boot OK (non-régression, check non inconditionnel)', async () => {
      process.env.AUTH_PROXY_ENABLED = 'false'
      delete process.env.AUTH_PROXY_SECRET

      const { env } = await (import('../config/env'))
      expect(env.AUTH_PROXY_ENABLED).toBe(false)
    })

    it('référence le code E015 quand AUTH_PROXY_SECRET est absent et AUTH_PROXY_ENABLED=true', async () => {
      const writeSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
      vi.spyOn(process, 'exit').mockImplementation((): never => {
        throw new Error('process.exit called')
      })
      process.env.AUTH_PROXY_ENABLED = 'true'
      delete process.env.AUTH_PROXY_SECRET

      await expect(import('../config/env')).rejects.toThrow('process.exit called')
      const message = writeSpy.mock.calls[0][0] as string
      expect(message).toContain('(see docs/errors.md#e015)')
    })

    it('AUTH_PROXY_SECRET trop court (< 32 caractères) → échec de validation Zod', async () => {
      vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
      vi.spyOn(process, 'exit').mockImplementation((): never => {
        throw new Error('process.exit called')
      })
      process.env.AUTH_PROXY_ENABLED = 'true'
      process.env.AUTH_PROXY_SECRET = 'tropcourt'

      await expect(import('../config/env')).rejects.toThrow('process.exit called')
    })

    it('AUTH_PROXY_TRUSTED_IPS avec une entrée CIDR malformée → process.exit(1) au démarrage', async () => {
      const writeSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
      vi.spyOn(process, 'exit').mockImplementation((): never => {
        throw new Error('process.exit called')
      })
      process.env.AUTH_PROXY_ENABLED = 'true'
      process.env.AUTH_PROXY_SECRET = 'a'.repeat(64)
      process.env.AUTH_PROXY_TRUSTED_IPS = '192.168.1.0/999'

      await expect(import('../config/env')).rejects.toThrow('process.exit called')
      const message = writeSpy.mock.calls[0][0] as string
      expect(message).toContain('(see docs/errors.md#e016)')
    })

    it('AUTH_PROXY_TRUSTED_IPS composé uniquement de séparateurs/espaces (",", "  ,  ") → process.exit(1), jamais un allowlist vide silencieux', async () => {
      const writeSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
      vi.spyOn(process, 'exit').mockImplementation((): never => {
        throw new Error('process.exit called')
      })
      process.env.AUTH_PROXY_ENABLED = 'true'
      process.env.AUTH_PROXY_SECRET = 'a'.repeat(64)
      process.env.AUTH_PROXY_TRUSTED_IPS = '  ,  '

      await expect(import('../config/env')).rejects.toThrow('process.exit called')
      const message = writeSpy.mock.calls[0][0] as string
      expect(message).toContain('(see docs/errors.md#e016)')
    })

    it('AUTH_PROXY_TRUSTED_IPS avec virgule finale/espaces → tolérée, boot OK', async () => {
      process.env.AUTH_PROXY_ENABLED = 'true'
      process.env.AUTH_PROXY_SECRET = 'a'.repeat(64)
      process.env.AUTH_PROXY_TRUSTED_IPS = ' 192.168.1.0/24 , 10.0.0.0/8 , '

      const { env } = await (import('../config/env'))
      expect(env.trustedIpRanges).toHaveLength(2)
    })

    it('AUTH_PROXY_TRUSTED_IPS absent du module exporté (remplacé par trustedIpRanges déjà parsé)', async () => {
      process.env.AUTH_PROXY_ENABLED = 'true'
      process.env.AUTH_PROXY_SECRET = 'a'.repeat(64)

      const { env } = await (import('../config/env'))
      expect('AUTH_PROXY_TRUSTED_IPS' in env).toBe(false)
      expect(env.trustedIpRanges).toEqual([])
    })
  })

  describe('validation croisée SHIPKEEPER_STACK_NAME / EXCLUDED_STACKS', () => {
    it('SHIPKEEPER_STACK_NAME présent dans EXCLUDED_STACKS → process.exit(1) référençant E017', async () => {
      const writeSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
      vi.spyOn(process, 'exit').mockImplementation((): never => {
        throw new Error('process.exit called')
      })
      process.env.SHIPKEEPER_STACK_NAME = 'shipkeeper'
      process.env.EXCLUDED_STACKS = 'portainer, shipkeeper, autre-stack'

      await expect(import('../config/env')).rejects.toThrow('process.exit called')
      const message = writeSpy.mock.calls[0][0] as string
      expect(message).toContain('SHIPKEEPER_STACK_NAME ne peut pas figurer dans EXCLUDED_STACKS')
      expect(message).toContain('(see docs/errors.md#e017)')
    })

    it('EXCLUDED_STACKS=portainer seul (cas nominal) → boot OK, non-régression', async () => {
      process.env.SHIPKEEPER_STACK_NAME = 'shipkeeper'
      process.env.EXCLUDED_STACKS = 'portainer'

      const { env } = await (import('../config/env'))
      expect(env.SHIPKEEPER_STACK_NAME).toBe('shipkeeper')
      expect(env.excludedStacks).toEqual(['portainer'])
    })

    // Comportement voulu, pas un gap - voir la justification (Docker Compose impose des
    // noms de stack en minuscules strictes) dans le commentaire au-dessus du check dans config/env.ts.
    it('casse différente ("Shipkeeper" vs "shipkeeper") → pas de correspondance, boot OK', async () => {
      process.env.SHIPKEEPER_STACK_NAME = 'shipkeeper'
      process.env.EXCLUDED_STACKS = 'portainer, Shipkeeper'

      const { env } = await (import('../config/env'))
      expect(env.excludedStacks).toEqual(['portainer', 'Shipkeeper'])
    })
  })

  describe('EXTERNAL_TLS_ENABLED - distinction "absent, défaut appliqué" vs "explicitement fourni"', () => {
    it('absente → EXTERNAL_TLS_ENABLED=false (défaut sûr pour le HTTP direct) et EXTERNAL_TLS_ENABLED_EXPLICIT=false', async () => {
      delete process.env.EXTERNAL_TLS_ENABLED

      const { env } = await (import('../config/env'))
      expect(env.EXTERNAL_TLS_ENABLED).toBe(false)
      expect(env.EXTERNAL_TLS_ENABLED_EXPLICIT).toBe(false)
    })

    it("chaîne vide → traitée comme absente (mêmes valeurs que l'absence pure)", async () => {
      process.env.EXTERNAL_TLS_ENABLED = ''

      const { env } = await (import('../config/env'))
      expect(env.EXTERNAL_TLS_ENABLED).toBe(false)
      expect(env.EXTERNAL_TLS_ENABLED_EXPLICIT).toBe(false)
    })

    it('explicitement "false" → EXTERNAL_TLS_ENABLED=false MAIS EXTERNAL_TLS_ENABLED_EXPLICIT=true (distinction du cas absent)', async () => {
      process.env.EXTERNAL_TLS_ENABLED = 'false'

      const { env } = await (import('../config/env'))
      expect(env.EXTERNAL_TLS_ENABLED).toBe(false)
      expect(env.EXTERNAL_TLS_ENABLED_EXPLICIT).toBe(true)
    })

    it('explicitement "true" → EXTERNAL_TLS_ENABLED=true et EXTERNAL_TLS_ENABLED_EXPLICIT=true', async () => {
      process.env.EXTERNAL_TLS_ENABLED = 'true'

      const { env } = await (import('../config/env'))
      expect(env.EXTERNAL_TLS_ENABLED).toBe(true)
      expect(env.EXTERNAL_TLS_ENABLED_EXPLICIT).toBe(true)
    })

    it('valeur invalide (ni "true" ni "false") → échec de validation Zod, process.exit(1)', async () => {
      vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
      vi.spyOn(process, 'exit').mockImplementation((): never => {
        throw new Error('process.exit called')
      })
      process.env.EXTERNAL_TLS_ENABLED = 'yes'

      await expect(import('../config/env')).rejects.toThrow('process.exit called')
    })
  })

  describe('PORTAINER_MIN_VERSION - supprimée, seuil intégré au code', () => {
    it('absente → PORTAINER_MIN_VERSION_IGNORED=false', async () => {
      delete process.env.PORTAINER_MIN_VERSION
      const { env } = await import('../config/env')
      expect(env.PORTAINER_MIN_VERSION_IGNORED).toBe(false)
      expect(env).not.toHaveProperty('PORTAINER_MIN_VERSION')
    })

    it("chaîne vide → traitée comme absente", async () => {
      process.env.PORTAINER_MIN_VERSION = ''
      const { env } = await import('../config/env')
      expect(env.PORTAINER_MIN_VERSION_IGNORED).toBe(false)
    })

    it('encore définie (même invalide) → boot OK, jamais de process.exit, PORTAINER_MIN_VERSION_IGNORED=true', async () => {
      const exitSpy = vi.spyOn(process, 'exit').mockImplementation((): never => {
        throw new Error('process.exit called')
      })
      process.env.PORTAINER_MIN_VERSION = 'not-a-version'
      const { env } = await import('../config/env')
      expect(env.PORTAINER_MIN_VERSION_IGNORED).toBe(true)
      expect(env).not.toHaveProperty('PORTAINER_MIN_VERSION')
      expect(exitSpy).not.toHaveBeenCalled()
    })
  })

  describe('isDockerhubConfigured - les deux credentials sont requis ensemble', () => {
    it('DOCKERHUB_USERNAME et DOCKERHUB_TOKEN présents → true', async () => {
      const { isDockerhubConfigured } = await import('../config/env')
      expect(isDockerhubConfigured({ DOCKERHUB_USERNAME: 'user', DOCKERHUB_TOKEN: 'token' })).toBe(true)
    })

    it('un seul des deux présent → false', async () => {
      const { isDockerhubConfigured } = await import('../config/env')
      expect(isDockerhubConfigured({ DOCKERHUB_USERNAME: 'user', DOCKERHUB_TOKEN: undefined })).toBe(false)
      expect(isDockerhubConfigured({ DOCKERHUB_USERNAME: undefined, DOCKERHUB_TOKEN: 'token' })).toBe(false)
    })

    it('aucun des deux → false', async () => {
      const { isDockerhubConfigured } = await import('../config/env')
      expect(isDockerhubConfigured({ DOCKERHUB_USERNAME: undefined, DOCKERHUB_TOKEN: undefined })).toBe(false)
    })
  })

  describe('isNtfyConfigured - URL et topic sont requis ensemble', () => {
    it('NTFY_URL et NTFY_TOPIC présents → true', async () => {
      const { isNtfyConfigured } = await import('../config/env')
      expect(isNtfyConfigured({ NTFY_URL: 'https://ntfy.example.com', NTFY_TOPIC: 'shipkeeper' })).toBe(true)
    })

    it('NTFY_URL seule → false', async () => {
      const { isNtfyConfigured } = await import('../config/env')
      expect(isNtfyConfigured({ NTFY_URL: 'https://ntfy.example.com', NTFY_TOPIC: undefined })).toBe(false)
    })

    it('NTFY_TOPIC seul → false', async () => {
      const { isNtfyConfigured } = await import('../config/env')
      expect(isNtfyConfigured({ NTFY_URL: undefined, NTFY_TOPIC: 'shipkeeper' })).toBe(false)
    })
  })
})
