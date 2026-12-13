import { scrypt, randomBytes, createHash, timingSafeEqual, randomUUID } from 'node:crypto'
import jwt from 'jsonwebtoken'
import type { Kysely, Transaction } from 'kysely'
import type { Role } from '../../shared/types'
import type { DB } from '../db/schema'
import { logger } from '../logger'

// Hachage des mots de passe (V1, T9) : scrypt N=2^14, r=8, p=5, paramètres stockés dans le haché
// (scrypt$N$r$p$sel$haché, hexadécimal) pour pouvoir les relever plus tard sans migration. L'ancien format
// sel:haché (N=2^14, r=8, p=1 implicites) reste accepté ; la route de connexion le réécrit à la première
// connexion réussie (passwordHashNeedsUpgrade).
const SCRYPT_KEYLEN = 64
const SALT_BYTES = 16
interface ScryptParams { N: number; r: number; p: number }
const CURRENT: ScryptParams = { N: 16384, r: 8, p: 5 }
const LEGACY: ScryptParams = { N: 16384, r: 8, p: 1 }

// Bornes des paramètres lus en base : un haché altéré ne doit ni épuiser la mémoire ni bloquer le processus.
// Mémoire de scrypt : 128 * N * r octets, plafonnée à 64 Mio (N=2^14, r=8 : 16 Mio).
const MIN_LOG2_N = 10
const MAX_LOG2_N = 17
const MAX_R = 16
const MAX_P = 16
const MAX_MEMORY = 64 * 1024 * 1024

const HEX = /^[0-9a-f]+$/
const DECIMAL = /^[1-9][0-9]{0,9}$/

interface ParsedHash { params: ScryptParams; salt: string; derived: Buffer; legacy: boolean }

function withinBounds({ N, r, p }: ScryptParams): boolean {
  const log2N = Math.log2(N)
  return Number.isInteger(log2N) && log2N >= MIN_LOG2_N && log2N <= MAX_LOG2_N
    && r >= 1 && r <= MAX_R && p >= 1 && p <= MAX_P && 128 * N * r <= MAX_MEMORY
}

// null : haché illisible (format, paramètre hors bornes, sel ou haché mal formé).
function parseHash(hash: string): ParsedHash | null {
  let params: ScryptParams
  let salt: string | undefined
  let hex: string | undefined
  let legacy = false
  const parts = hash.split('$')
  if (parts.length === 6 && parts[0] === 'scrypt') {
    const [, n, r, p] = parts
    if (![n, r, p].every(v => v !== undefined && DECIMAL.test(v))) return null
    params = { N: Number(n), r: Number(r), p: Number(p) }
    salt = parts[4]
    hex = parts[5]
  } else if (parts.length === 1) {
    const legacyParts = hash.split(':')
    salt = legacyParts[0]
    hex = legacyParts[1]
    params = LEGACY
    legacy = true
  } else {
    return null
  }
  if (!withinBounds(params)) return null
  if (salt === undefined || hex === undefined || !HEX.test(salt) || !HEX.test(hex)) return null
  if (salt.length !== SALT_BYTES * 2 || hex.length !== SCRYPT_KEYLEN * 2) return null
  return { params, salt, derived: Buffer.from(hex, 'hex'), legacy }
}

function scryptAsync(password: string, salt: string, { N, r, p }: ScryptParams): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, SCRYPT_KEYLEN, { N, r, p, maxmem: MAX_MEMORY + 1024 * 1024 }, (err, buf) => {
      if (err) reject(err)
      else resolve(buf)
    })
  })
}

function formatHash({ N, r, p }: ScryptParams, salt: string, derived: Buffer): string {
  return ['scrypt', N.toString(), r.toString(), p.toString(), salt, derived.toString('hex')].join('$')
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SALT_BYTES).toString('hex')
  return formatHash(CURRENT, salt, await scryptAsync(password, salt, CURRENT))
}

// Haché illisible : refus, jamais d'exception.
export async function verifyPassword(password: string, hash: string): Promise<boolean> {
  const parsed = parseHash(hash)
  if (parsed === null) return false
  let derived: Buffer
  try {
    derived = await scryptAsync(password, parsed.salt, parsed.params)
  } catch (err) {
    // Nom de l'erreur seulement : jamais le mot de passe ni le haché.
    logger.warn({ errName: err instanceof Error ? err.name : typeof err }, 'Password verification failed - scrypt error')
    return false
  }
  return derived.length === parsed.derived.length && timingSafeEqual(derived, parsed.derived)
}

// Haché valide mais à réécrire aux paramètres courants (ancien format, ou paramètres différents).
export function passwordHashNeedsUpgrade(hash: string): boolean {
  const parsed = parseHash(hash)
  if (parsed === null) return false
  return parsed.legacy || parsed.params.N !== CURRENT.N || parsed.params.r !== CURRENT.r || parsed.params.p !== CURRENT.p
}

// Haché vérifié pour un compte inexistant : mêmes paramètres qu'un vrai compte, donc même coût (pas d'énumération
// des noms d'utilisateur par le temps de réponse).
export const DUMMY_PASSWORD_HASH = formatHash(CURRENT, '0'.repeat(SALT_BYTES * 2), Buffer.alloc(SCRYPT_KEYLEN))

export interface TokenPayload {
  sub: string
  username: string
  role: Role
  // Injecté automatiquement par jwt.sign() - pas explicitement posé par generateAccessToken().
  iat?: number
}

export function generateAccessToken(
  user: { id: string; username: string; role: Role },
  secret: string,
  ttlSeconds: number
): string {
  const payload: TokenPayload = { sub: user.id, username: user.username, role: user.role }
  return jwt.sign(payload, secret, { algorithm: 'HS256', expiresIn: ttlSeconds })
}

export function verifyAccessToken(token: string, secret: string): TokenPayload {
  return jwt.verify(token, secret, { algorithms: ['HS256'] }) as TokenPayload
}

export function generateRefreshToken(): string {
  return randomBytes(64).toString('hex')
}

export function hashRefreshToken(raw: string): string {
  return createHash('sha256').update(raw).digest('hex')
}

export function generateSessionId(): string {
  return randomUUID()
}

// Extrait de backend/routes/admin.ts (finding #2, audit 2026-07-27) - révocation de session au
// changement de mot de passe/rôle. Accepte un exécuteur (Kysely<DB> ou Transaction<DB>) plutôt
// que de posséder sa propre transaction interne : les deux appelants (admin.ts, qui met à jour
// username/role/password_hash dans le même mouvement ; auth.ts:/password, qui met à jour
// password_hash) doivent composer cet appel DANS leur propre transaction pour préserver la
// garantie déjà documentée - si la révocation échouait après que credentials_changed_at (ou le
// hash) a déjà été écrit dans une transaction séparée, un refresh_token volé et non révoqué
// produirait un nouvel access_token qui passerait le check du middleware sans problème.
export async function revokeAllSessionsAndMarkCredentialsChanged(
  executor: Kysely<DB> | Transaction<DB>,
  userId: string
): Promise<void> {
  await executor
    .updateTable('users')
    .set({ credentials_changed_at: Math.floor(Date.now() / 1000) })
    .where('id', '=', userId)
    .execute()
  await executor
    .updateTable('user_sessions')
    .set({ revoked_at: new Date().toISOString() })
    .where('user_id', '=', userId)
    .where('revoked_at', 'is', null)
    .execute()
}
