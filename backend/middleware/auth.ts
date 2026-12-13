import type { Request, Response, NextFunction, RequestHandler } from 'express'
import { timingSafeEqual } from 'node:crypto'
import ipaddr from 'ipaddr.js'
import { verifyAccessToken } from '../services/auth'
import { db } from '../db/client'
import { env } from '../config/env'
import { logger } from '../logger'
import type { Role } from '../../shared/types'

declare module 'express-serve-static-core' {
  interface Request {
    user?: {
      id: string
      username: string
      role: Role
    }
  }
}

const ROLE_RANK: Record<Role, number> = { viewer: 0, operator: 1, admin: 2 }

function hasRole(userRole: Role, requiredRoles: Role[]): boolean {
  if (requiredRoles.length === 0) return true
  const userRank = ROLE_RANK[userRole]
  return requiredRoles.some(r => userRank >= ROLE_RANK[r])
}

// AUTH_PROXY_ENABLED mode: the shared secret is the base guarantee that a request actually
// came through the trusted reverse proxy, independent of network topology. Compared with
// timingSafeEqual on equal-length buffers - a length mismatch is rejected directly, never
// passed to timingSafeEqual (which throws on unequal lengths).
function isProxySecretValid(req: Request): boolean {
  if (!env.AUTH_PROXY_SECRET) return false
  const headerValue = req.headers['x-proxy-auth-secret']
  // Express types this string | string[] | undefined - a duplicated header (array) is treated
  // as "secret absent", never coerced with an unchecked `as string`.
  const candidate = Array.isArray(headerValue) ? undefined : headerValue
  if (!candidate) return false
  const candidateBuf = Buffer.from(candidate)
  const secretBuf = Buffer.from(env.AUTH_PROXY_SECRET)
  if (candidateBuf.length !== secretBuf.length) return false
  return timingSafeEqual(candidateBuf, secretBuf)
}

// AUTH_PROXY_TRUSTED_IPS is an optional additional layer, ANDed with the secret above - an
// empty list means the layer is not configured, so it never blocks. Deliberately uses
// req.socket.remoteAddress (the real TCP peer), never req.ip / `trust proxy`: the latter can be
// fed by a forgeable X-Forwarded-For header, which would reopen exactly the spoofing hole this
// mechanism exists to close. Do not "fix" this to req.ip.
function isSourceIpTrusted(req: Request): boolean {
  if (env.trustedIpRanges.length === 0) return true
  const remoteAddress = req.socket.remoteAddress
  if (!remoteAddress) return false
  try {
    const addr = ipaddr.process(remoteAddress)
    return env.trustedIpRanges.some(range => {
      try {
        // A range in a different address family (e.g. an IPv6 CIDR while addr is IPv4) throws
        // in ipaddr.js - caught per-entry so a family mismatch on one entry only means "no
        // match on this entry", never an abort of the whole allowlist check.
        return addr.match(range)
      } catch {
        return false
      }
    })
  } catch {
    return false
  }
}

// Exception explicite au principe JWT stateless (documentée dans docs/dev/security-rules.md,
// finding #2 de l'audit 2026-07-27) : un cache court-lived évite une lecture DB à chaque
// requête authentifiée, au prix d'une fenêtre de 5-10s où un token révoqué par changement de
// mot de passe/rôle reste accepté. Pas de purge active des entrées expirées au-delà de
// l'écrasement par clé - sans impact à l'échelle homelab visée par ce projet.
const CREDENTIALS_CHANGED_AT_CACHE_TTL_MS = 7000
const credentialsChangedAtCache = new Map<string, { value: number | null; expiresAt: number }>()

async function getCredentialsChangedAt(userId: string): Promise<number | null> {
  const cached = credentialsChangedAtCache.get(userId)
  if (cached && Date.now() < cached.expiresAt) {
    return cached.value
  }
  const row = await db
    .selectFrom('users')
    .select('credentials_changed_at')
    .where('id', '=', userId)
    .executeTakeFirst()
  const value = row?.credentials_changed_at ?? null
  credentialsChangedAtCache.set(userId, { value, expiresAt: Date.now() + CREDENTIALS_CHANGED_AT_CACHE_TTL_MS })
  return value
}

export function requireAuth(roles: Role[] = []): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    void (async () => {
      // Auth proxy mode: trust header set by a trusted reverse proxy, but only once the
      // request's origin is verified - never trust the header blindly (finding: audit
      // 2026-07-27, docs/dev/security-rules.md). Every rejection below returns the same
      // generic 401 body regardless of which check failed, so a client can never use the
      // response to learn which of the two mechanisms it still needs to defeat - the real
      // cause is only in the Pino log.
      if (env.AUTH_PROXY_ENABLED) {
        if (!isProxySecretValid(req)) {
          logger.warn({ path: req.path }, 'AUTH_PROXY_ENABLED: invalid or missing X-Proxy-Auth-Secret')
          res.status(401).json({ error: 'Unauthorized' })
          return
        }
        if (!isSourceIpTrusted(req)) {
          logger.warn(
            { path: req.path, remoteAddress: req.socket.remoteAddress },
            'AUTH_PROXY_ENABLED: request source IP not in AUTH_PROXY_TRUSTED_IPS'
          )
          res.status(401).json({ error: 'Unauthorized' })
          return
        }
        const proxyUsername = req.headers[env.AUTH_PROXY_HEADER.toLowerCase()]
        if (!proxyUsername || typeof proxyUsername !== 'string') {
          res.status(401).json({ error: 'Unauthorized' })
          return
        }
        const user = await db
          .selectFrom('users')
          .select(['id', 'username', 'role'])
          .where('username', '=', proxyUsername)
          .executeTakeFirst()
        if (!user) {
          res.status(401).json({ error: 'Unauthorized' })
          return
        }
        if (!hasRole(user.role, roles)) {
          res.status(403).json({ error: 'Forbidden' })
          return
        }
        req.user = user
        next()
        return
      }

      // JWT cookie mode
      const cookies = req.cookies as Record<string, string | undefined>
      const token = cookies['access_token']
      if (!token) {
        res.status(401).json({ error: 'Unauthorized' })
        return
      }
      try {
        const payload = verifyAccessToken(token, env.AUTH_SECRET)

        // Échec fermé : un `iat` absent/invalide ne doit jamais faire passer silencieusement
        // le token (une comparaison `undefined < number` vaudrait `false` en JS). En pratique
        // jwt.sign() pose toujours `iat` par défaut - ce cas ne devrait jamais se déclencher.
        if (typeof payload.iat !== 'number') {
          res.status(401).json({ error: 'Unauthorized' })
          return
        }
        const credentialsChangedAt = await getCredentialsChangedAt(payload.sub)
        if (credentialsChangedAt !== null && payload.iat < credentialsChangedAt) {
          res.status(401).json({ error: 'Unauthorized' })
          return
        }

        if (!hasRole(payload.role, roles)) {
          res.status(403).json({ error: 'Forbidden' })
          return
        }
        req.user = { id: payload.sub, username: payload.username, role: payload.role }
        next()
      } catch {
        res.status(401).json({ error: 'Unauthorized' })
      }
    })().catch(next)
  }
}
