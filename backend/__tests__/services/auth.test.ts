import { describe, it, expect, vi } from 'vitest'
import { randomBytes, scryptSync } from 'node:crypto'
import jwt from 'jsonwebtoken'
import {
  hashPassword,
  verifyPassword,
  generateAccessToken,
  verifyAccessToken,
  generateRefreshToken,
  hashRefreshToken,
  passwordHashNeedsUpgrade,
  DUMMY_PASSWORD_HASH,
} from '../../services/auth'

const TEST_SECRET = 'test-secret-at-least-32-chars-long'

describe('hashPassword + verifyPassword', () => {
  it('génère un hash différent du password en clair', async () => {
    const hash = await hashPassword('mypassword')
    expect(hash).not.toBe('mypassword')
    expect(hash).not.toContain('mypassword')
  })

  it('retourne true pour le bon mot de passe', async () => {
    const hash = await hashPassword('correct')
    expect(await verifyPassword('correct', hash)).toBe(true)
  })

  it('retourne false pour un mauvais mot de passe', async () => {
    const hash = await hashPassword('correct')
    expect(await verifyPassword('wrong', hash)).toBe(false)
  })

  it('génère des hashes différents pour le même password (sel unique)', async () => {
    const h1 = await hashPassword('same')
    const h2 = await hashPassword('same')
    expect(h1).not.toBe(h2)
    expect(await verifyPassword('same', h1)).toBe(true)
    expect(await verifyPassword('same', h2)).toBe(true)
  })

  it('retourne false si le hash est malformé', async () => {
    expect(await verifyPassword('any', 'malformed')).toBe(false)
    expect(await verifyPassword('any', '')).toBe(false)
  })
})

describe('generateAccessToken + verifyAccessToken', () => {
  const user = { id: 'user-uuid-1', username: 'admin', role: 'admin' as const }

  it('génère un JWT décodable avec les bons claims', () => {
    const token = generateAccessToken(user, TEST_SECRET, 900)
    const payload = verifyAccessToken(token, TEST_SECRET)
    expect(payload.sub).toBe(user.id)
    expect(payload.username).toBe(user.username)
    expect(payload.role).toBe(user.role)
  })

  it('rejette un token avec une mauvaise clé', () => {
    const token = generateAccessToken(user, TEST_SECRET, 900)
    expect(() => verifyAccessToken(token, 'wrong-secret')).toThrow()
  })

  it('rejette un token expiré', async () => {
    const token = generateAccessToken(user, TEST_SECRET, 1)
    await new Promise(r => setTimeout(r, 1100))
    expect(() => verifyAccessToken(token, TEST_SECRET)).toThrow()
  })

  it('rejette un token forgé avec alg: none', () => {
    const forged = jwt.sign({ sub: user.id, username: user.username, role: user.role }, '', {
      algorithm: 'none',
    })
    expect(() => verifyAccessToken(forged, TEST_SECRET)).toThrow()
  })

  it('rejette un token forgé avec alg: HS384 (même secret)', () => {
    const forged = jwt.sign({ sub: user.id, username: user.username, role: user.role }, TEST_SECRET, {
      algorithm: 'HS384',
    })
    expect(() => verifyAccessToken(forged, TEST_SECRET)).toThrow()
  })
})

describe('generateRefreshToken', () => {
  it('retourne une string hex de 128 caractères (64 bytes)', () => {
    const token = generateRefreshToken()
    expect(token).toHaveLength(128)
    expect(/^[0-9a-f]+$/.test(token)).toBe(true)
  })

  it('génère des tokens uniques', () => {
    const t1 = generateRefreshToken()
    const t2 = generateRefreshToken()
    expect(t1).not.toBe(t2)
  })
})

describe('hashRefreshToken', () => {
  it('retourne un hash SHA-256 hex déterministe', () => {
    const raw = generateRefreshToken()
    const h1 = hashRefreshToken(raw)
    const h2 = hashRefreshToken(raw)
    expect(h1).toBe(h2)
    expect(h1).toHaveLength(64)
  })

  it('hash différent pour des tokens différents', () => {
    const h1 = hashRefreshToken(generateRefreshToken())
    const h2 = hashRefreshToken(generateRefreshToken())
    expect(h1).not.toBe(h2)
  })
})

describe('non-exposition de PORTAINER_API_KEY', () => {
  it("le module auth.ts n'exporte jamais PORTAINER_API_KEY", async () => {
    const mod = await import('../../services/auth')
    const apiKey = process.env['PORTAINER_API_KEY'] ?? 'sentinel-api-key'
    // Module source should not contain the API key at runtime
    const moduleStr = JSON.stringify(
      Object.fromEntries(
        Object.entries(mod).map(([k, v]) => [k, typeof v === 'function' ? v.toString() : String(v)])
      )
    )
    expect(moduleStr).not.toContain(apiKey)
  })
})

// Ancien format (avant T9) : sel:haché, paramètres implicites N=2^14, r=8, p=1.
function legacyHash(password: string): string {
  const salt = randomBytes(16).toString('hex')
  return `${salt}:${scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 }).toString('hex')}`
}

function storedHash(password: string, N: number, r: number, p: number): string {
  const salt = randomBytes(16).toString('hex')
  const derived = scryptSync(password, salt, 64, { N, r, p, maxmem: 256 * 1024 * 1024 }).toString('hex')
  return ['scrypt', N.toString(), r.toString(), p.toString(), salt, derived].join('$')
}

const SALT = 'a'.repeat(32)
const DERIVED = 'b'.repeat(128)
const fields = (...parts: string[]) => parts.join('$')

describe('scrypt N=2^14, r=8, p=5, paramètres stockés (T9)', () => {
  it('format : scrypt$N$r$p$sel$haché', async () => {
    expect(await hashPassword('pw-T9')).toMatch(/^scrypt\$16384\$8\$5\$[0-9a-f]{32}\$[0-9a-f]{128}$/)
  })

  it('les paramètres sont lus dans le haché : un haché p=2 se vérifie avec p=2', async () => {
    const hash = storedHash('pw-T9', 16384, 8, 2)
    expect(await verifyPassword('pw-T9', hash)).toBe(true)
    expect(await verifyPassword('nope', hash)).toBe(false)
    expect(passwordHashNeedsUpgrade(hash)).toBe(true)
  })

  it('ancien format sel:haché : accepté, à mettre à niveau', async () => {
    const hash = legacyHash('pw-legacy')
    expect(await verifyPassword('pw-legacy', hash)).toBe(true)
    expect(await verifyPassword('wrong', hash)).toBe(false)
    expect(passwordHashNeedsUpgrade(hash)).toBe(true)
  })

  it('haché aux paramètres courants : rien à mettre à niveau', async () => {
    expect(passwordHashNeedsUpgrade(await hashPassword('x'))).toBe(false)
  })

  it.each([
    ['N trop grand (2^20)', fields('scrypt', '1048576', '8', '5', SALT, DERIVED)],
    ['N pas une puissance de 2', fields('scrypt', '16000', '8', '5', SALT, DERIVED)],
    ['N trop petit (2^4)', fields('scrypt', '16', '8', '5', SALT, DERIVED)],
    ['r trop grand', fields('scrypt', '16384', '64', '5', SALT, DERIVED)],
    ['p trop grand', fields('scrypt', '16384', '8', '1000', SALT, DERIVED)],
    ['p nul', fields('scrypt', '16384', '8', '0', SALT, DERIVED)],
    ['paramètre non numérique', fields('scrypt', 'abc', '8', '5', SALT, DERIVED)],
    ['paramètre avec exposant', fields('scrypt', '1e4', '8', '5', SALT, DERIVED)],
    ['sel non hexadécimal', fields('scrypt', '16384', '8', '5', 'z'.repeat(32), DERIVED)],
    ['haché de mauvaise longueur', fields('scrypt', '16384', '8', '5', SALT, 'b'.repeat(10))],
    ['haché non hexadécimal', fields('scrypt', '16384', '8', '5', SALT, 'g'.repeat(128))],
    ['champ manquant', fields('scrypt', '16384', '8', SALT, DERIVED)],
    ['algorithme inconnu', fields('argon2', '16384', '8', '5', SALT, DERIVED)],
    ['ancien format, haché non hexadécimal', `${SALT}:${'g'.repeat(128)}`],
    ['vide', ''],
  ])('haché illisible (%s) : refus, sans exception', async (_title, hash) => {
    await expect(verifyPassword('any', hash)).resolves.toBe(false)
  })

  it('haché factice des comptes inexistants : paramètres courants, même coût qu\'un vrai compte', () => {
    expect(passwordHashNeedsUpgrade(DUMMY_PASSWORD_HASH)).toBe(false)
  })
})

// Coût du haché factice vérifié par construction (et non chronométré) : passwordHashNeedsUpgrade renvoie aussi false
// pour un haché illisible, auquel cas verifyPassword refuserait sans lancer scrypt et la réponse serait plus rapide
// pour un compte inexistant. Ici, vérifier le haché factice appelle scrypt exactement comme hashPassword pour un vrai
// compte : même longueur de sel, même longueur de clé, mêmes paramètres (N, r, p, maxmem).
describe('haché factice des comptes inexistants : même appel scrypt qu\'un vrai compte', () => {
  it('verifyPassword(DUMMY_PASSWORD_HASH) appelle scrypt une fois, comme hashPassword', async () => {
    vi.resetModules()
    const calls: { saltLength: number; keylen: number; options: unknown }[] = []
    vi.doMock('node:crypto', async importOriginal => {
      const actual = await importOriginal<typeof import('node:crypto')>()
      return {
        ...actual,
        scrypt: (
          password: string, salt: string, keylen: number, options: import('node:crypto').ScryptOptions,
          cb: (err: Error | null, derived: Buffer) => void,
        ) => {
          calls.push({ saltLength: salt.length, keylen, options })
          actual.scrypt(password, salt, keylen, options, cb)
        },
      }
    })
    try {
      const auth = await import('../../services/auth')

      await auth.hashPassword('Real-Account-Pw1!')
      await expect(auth.verifyPassword('any-password', auth.DUMMY_PASSWORD_HASH)).resolves.toBe(false)

      expect(calls).toHaveLength(2)
      expect(calls[1]).toEqual(calls[0])
    } finally {
      vi.doUnmock('node:crypto')
    }
  })
})

describe('verifyPassword : échec de scrypt journalisé par le nom de l\'erreur seulement (suite de T9)', () => {
  it('ni mot de passe ni haché dans le journal', async () => {
    vi.resetModules()
    const warn = vi.fn()
    vi.doMock('../../logger', () => ({ logger: { info: vi.fn(), warn, error: vi.fn(), debug: vi.fn() } }))
    vi.doMock('node:crypto', async importOriginal => {
      const actual = await importOriginal<typeof import('node:crypto')>()
      return {
        ...actual,
        scrypt: (_p: unknown, _s: unknown, _k: unknown, _o: unknown, cb: (err: Error | null, buf?: Buffer) => void) => {
          cb(new RangeError('Invalid scrypt params: memory limit exceeded'))
        },
      }
    })
    const { verifyPassword: verify } = await import('../../services/auth')
    const hash = ['scrypt', '16384', '8', '5', 'c'.repeat(32), 'd'.repeat(128)].join('$')

    await expect(verify('Secret-Canary-Pw', hash)).resolves.toBe(false)

    expect(warn).toHaveBeenCalledWith({ errName: 'RangeError' }, 'Password verification failed - scrypt error')
    const logged = JSON.stringify(warn.mock.calls)
    expect(logged).not.toContain('Secret-Canary-Pw')
    expect(logged).not.toContain('c'.repeat(32))
    vi.doUnmock('node:crypto')
    vi.doUnmock('../../logger')
  })
})
