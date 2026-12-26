import { Router } from 'express'
import { z } from 'zod'
import { randomUUID } from 'node:crypto'
import type { Response } from 'express'
import { db } from '../db/client'
import { env } from '../config/env'
import { logger } from '../logger'
import {
  hashPassword,
  verifyPassword,
  passwordHashNeedsUpgrade,
  DUMMY_PASSWORD_HASH,
  generateAccessToken,
  generateRefreshToken,
  hashRefreshToken,
  generateSessionId,
  revokeAllSessionsAndMarkCredentialsChanged,
} from '../services/auth'
import { requireAuth } from '../middleware/auth'
import { validate } from '../middleware/validate'
import { asyncRoute } from '../utils/asyncHandler'
import { validateSetupToken, invalidateSetupToken } from '../services/setupToken'
import { withLoginLock } from '../services/loginMutex'

export const authRouter = Router()

const loginSchema = z.object({
  username: z.string().min(1),
  password: z.string().min(1),
})

const setupSchema = z.object({
  username: z.string().min(1).max(64),
  password: z.string().min(8),
  token: z.string().min(1),
})

const passwordChangeSchema = z.object({
  currentPassword: z.string().min(1),
  newPassword: z.string().min(8),
})

const isSecure = env.EXTERNAL_TLS_ENABLED
const sameSite = env.NODE_ENV === 'production' ? 'strict' : 'lax'

function setAuthCookies(res: Response, accessToken: string, refreshToken: string) {
  res.cookie('access_token', accessToken, {
    httpOnly: true,
    secure: isSecure,
    sameSite,
    maxAge: env.AUTH_ACCESS_TOKEN_TTL * 1000,
  })
  res.cookie('refresh_token', refreshToken, {
    httpOnly: true,
    secure: isSecure,
    sameSite,
    maxAge: env.AUTH_REFRESH_TOKEN_TTL * 1000,
    path: '/api/auth',
  })
}

export function clearAuthCookies(res: Response) {
  res.cookie('access_token', '', { httpOnly: true, secure: isSecure, sameSite, maxAge: 0 })
  res.cookie('refresh_token', '', {
    httpOnly: true,
    secure: isSecure,
    sameSite,
    maxAge: 0,
    path: '/api/auth',
  })
}

// GET /api/auth/setup - check if first-time setup is needed
authRouter.get('/setup', asyncRoute(async (_req, res) => {
  const count = await db
    .selectFrom('users')
    .select(eb => eb.fn.countAll<number>().as('count'))
    .executeTakeFirstOrThrow()
  res.json({ setupRequired: Number(count.count) === 0 })
}))

// POST /api/auth/setup - create first admin (only if no users exist)
authRouter.post('/setup', validate(setupSchema), asyncRoute(async (req, res) => {
  const { username, password, token } = req.body as z.infer<typeof setupSchema>

  if (!validateSetupToken(token)) {
    res.status(401).json({ error: 'Unauthorized' })
    return
  }

  const passwordHash = await hashPassword(password)
  const userId = randomUUID()
  const now = new Date().toISOString()

  const created = await db.transaction().execute(async trx => {
    const flagResult = await trx
      .insertInto('preferences')
      .values({ key: 'setup_completed', value: '1', updated_at: now })
      .onConflict(oc => oc.column('key').doNothing())
      .executeTakeFirst()

    if (Number(flagResult.numInsertedOrUpdatedRows ?? 0) !== 1) {
      return false
    }

    await trx
      .insertInto('users')
      .values({ id: userId, username, password_hash: passwordHash, role: 'admin', created_at: now, updated_at: now, credentials_changed_at: null, next_attempt_at: null })
      .execute()
    return true
  })

  if (!created) {
    res.status(409).json({ error: 'Setup already completed' })
    return
  }

  invalidateSetupToken()
  logger.warn({ username }, 'First admin created via setup wizard')
  res.status(200).json({ user: { id: userId, username, role: 'admin' } })
}))

const MAX_BACKOFF_SECONDS = 60

// POST /api/auth/login
authRouter.post('/login', validate(loginSchema), asyncRoute(async (req, res) => {
  const { username, password } = req.body as z.infer<typeof loginSchema>

  await withLoginLock(username, async () => {
    const row = await db
      .selectFrom('users')
      .select(['id', 'username', 'password_hash', 'role', 'next_attempt_at'])
      .where('username', '=', username)
      .executeTakeFirst()

    // Backoff par compte (finding #3, audit 2026-07-27) : si le compte est encore en délai, 401 sans vérifier le
    // mot de passe, sans toucher au compteur ni au délai. Le scrypt contre le haché factice est quand même payé :
    // sans lui, ce 401 partait en quelques ms, contre ~200 ms pour un compte inexistant, et deux mauvais mots de
    // passe coup sur coup (le premier déclenche le backoff) suffisaient à savoir si un username existe.
    const nowSeconds = Math.floor(Date.now() / 1000)
    if (row?.next_attempt_at && row.next_attempt_at > nowSeconds) {
      await verifyPassword(password, DUMMY_PASSWORD_HASH)
      res.status(401).json({ error: 'Invalid credentials' })
      return
    }

    // Always run verifyPassword to prevent timing attacks
    const valid = row ? await verifyPassword(password, row.password_hash) : await verifyPassword(password, DUMMY_PASSWORD_HASH)

    if (!row || !valid) {
      if (row) {
        // Calcul entièrement dans la transaction, sur une relecture du compteur - pas sur la
        // valeur lue par le SELECT ci-dessus. La sérialisation par le mutex de connexion unique
        // de Kysely (cf. finding #1) garantit que chaque tentative concurrente voit le compteur
        // réellement à jour au moment de son calcul, condition nécessaire à une escalade
        // correcte du délai (sinon deux échecs quasi simultanés calculeraient tous deux leur
        // délai sur la même valeur "avant incrément").
        await db.transaction().execute(async trx => {
          const current = await trx
            .selectFrom('users')
            .select('failed_login_attempts')
            .where('id', '=', row.id)
            .executeTakeFirstOrThrow()
          const attempts = current.failed_login_attempts + 1
          const delaySeconds = Math.min(2 ** (attempts - 1), MAX_BACKOFF_SECONDS)
          const nextAttemptAt = Math.floor(Date.now() / 1000) + delaySeconds
          await trx
            .updateTable('users')
            .set({ failed_login_attempts: attempts, next_attempt_at: nextAttemptAt })
            .where('id', '=', row.id)
            .execute()
        })
      }
      res.status(401).json({ error: 'Invalid credentials' })
      return
    }

    // Ancien haché (T9) : réécrit aux paramètres courants avec le mot de passe qui vient d'être vérifié. Ni
    // credentials_changed_at ni les sessions ne bougent : le mot de passe est le même, rien n'est à révoquer.
    const upgradedHash = passwordHashNeedsUpgrade(row.password_hash) ? await hashPassword(password) : null
    const user = { id: row.id, username: row.username, role: row.role }
    const refreshToken = generateRefreshToken()
    const refreshTokenHash = hashRefreshToken(refreshToken)
    const sessionId = generateSessionId()
    const expiresAt = new Date(Date.now() + env.AUTH_REFRESH_TOKEN_TTL * 1000).toISOString()
    const now = new Date().toISOString()

    // La vérification (scrypt) s'est faite hors transaction, sur le haché lu au début : le mot de passe a pu changer
    // entre-temps (route /password, administrateur). La remise à zéro du ralentissement, la réécriture éventuelle du
    // haché et la session sont donc conditionnées à un haché inchangé, dans une seule transaction : sinon, 401, aucune
    // session, et le nouveau haché n'est jamais écrasé.
    const opened = await db.transaction().execute(async trx => {
      const updated = await trx
        .updateTable('users')
        .set({ failed_login_attempts: 0, next_attempt_at: null, ...(upgradedHash === null ? {} : { password_hash: upgradedHash }) })
        .where('id', '=', row.id)
        .where('password_hash', '=', row.password_hash)
        .executeTakeFirst()
      if (Number(updated.numUpdatedRows) !== 1) return false
      await trx
        .insertInto('user_sessions')
        .values({ id: sessionId, user_id: user.id, refresh_token: refreshTokenHash, created_at: now, expires_at: expiresAt, revoked_at: null })
        .execute()
      return true
    })
    if (!opened) {
      logger.warn({ userId: row.id }, 'Login rejected - password changed during verification')
      res.status(401).json({ error: 'Invalid credentials' })
      return
    }
    const accessToken = generateAccessToken(user, env.AUTH_SECRET, env.AUTH_ACCESS_TOKEN_TTL)

    setAuthCookies(res, accessToken, refreshToken)
    // externalTlsEnabledExplicit is only ever included on a real login response, never on
    // /api/auth/refresh (silent access-token renewal, see below) - the frontend toast this
    // flag drives must fire once per real login, never on the 15-minute silent refresh.
    res.json({
      user: { id: user.id, username: user.username, role: user.role },
      externalTlsEnabledExplicit: env.EXTERNAL_TLS_ENABLED_EXPLICIT,
    })
  })
}))

// POST /api/auth/refresh
authRouter.post('/refresh', asyncRoute(async (req, res) => {
  const cookies = req.cookies as Record<string, string | undefined>
  const rawToken = cookies['refresh_token']
  if (!rawToken) {
    res.status(401).json({ error: 'Unauthorized' })
    return
  }
  const tokenHash = hashRefreshToken(rawToken)
  const session = await db
    .selectFrom('user_sessions')
    .innerJoin('users', 'users.id', 'user_sessions.user_id')
    .select(['user_sessions.id as sessionId', 'users.id as userId', 'users.username', 'users.role', 'user_sessions.expires_at', 'user_sessions.revoked_at'])
    .where('user_sessions.refresh_token', '=', tokenHash)
    .executeTakeFirst()

  if (!session || session.revoked_at || new Date(session.expires_at) < new Date()) {
    res.status(401).json({ error: 'Unauthorized' })
    return
  }

  const user = { id: session.userId, username: session.username, role: session.role }
  const accessToken = generateAccessToken(user, env.AUTH_SECRET, env.AUTH_ACCESS_TOKEN_TTL)
  res.cookie('access_token', accessToken, {
    httpOnly: true,
    secure: isSecure,
    sameSite,
    maxAge: env.AUTH_ACCESS_TOKEN_TTL * 1000,
  })
  res.json({})
}))

// POST /api/auth/logout
authRouter.post('/logout', asyncRoute(async (req, res) => {
  const cookies = req.cookies as Record<string, string | undefined>
  const rawToken = cookies['refresh_token']
  if (rawToken) {
    const tokenHash = hashRefreshToken(rawToken)
    await db
      .updateTable('user_sessions')
      .set({ revoked_at: new Date().toISOString() })
      .where('refresh_token', '=', tokenHash)
      .where('revoked_at', 'is', null)
      .execute()
  }
  clearAuthCookies(res)
  res.json({})
}))

// POST /api/auth/password - self-service : tout rôle authentifié peut changer son propre mot
// de passe, ancien mot de passe requis. Distinct de PUT /api/admin/users/:id (reset admin→tiers,
// sans vérification de l'ancien mot de passe, bloqué sur soi-même - backend/routes/admin.ts).
authRouter.post('/password', requireAuth(), validate(passwordChangeSchema), asyncRoute(async (req, res) => {
  const { currentPassword, newPassword } = req.body as z.infer<typeof passwordChangeSchema>
  const userId = req.user!.id

  const row = await db
    .selectFrom('users')
    .select(['id', 'password_hash'])
    .where('id', '=', userId)
    .executeTakeFirstOrThrow()

  const valid = await verifyPassword(currentPassword, row.password_hash)
  if (!valid) {
    // Réponse générique, ni le log ni la réponse HTTP n'indiquent que c'est spécifiquement
    // l'ancien mot de passe qui est faux (pas d'oracle) - même principe que la réponse 401
    // générique retenue pour AUTH_PROXY_ENABLED plus tôt dans ce projet.
    logger.warn({ userId }, 'Password change rejected: current password verification failed')
    res.status(401).json({ error: 'Unauthorized' })
    return
  }

  // Resoumettre le même mot de passe est autorisé intentionnellement, pas un oubli de
  // validation : ce endpoint reste un mécanisme légitime de déconnexion forcée globale
  // (révocation de toutes les sessions actives) sans nécessiter un mot de passe différent.
  const newPasswordHash = await hashPassword(newPassword)

  // Même principe d'atomicité que admin.ts (finding #2, audit 2026-07-27) : le hash et la
  // révocation doivent réussir ou échouer ensemble, jamais l'un sans l'autre.
  await db.transaction().execute(async trx => {
    await trx.updateTable('users').set({ password_hash: newPasswordHash }).where('id', '=', userId).execute()
    await revokeAllSessionsAndMarkCredentialsChanged(trx, userId)
  })

  clearAuthCookies(res)
  res.json({ success: true })
}))

// GET /api/auth/me
authRouter.get('/me', requireAuth(), (req, res) => {
  res.json({ user: req.user })
})
