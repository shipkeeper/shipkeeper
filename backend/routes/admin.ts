import { Router } from 'express'
import { z } from 'zod'
import { randomUUID } from 'node:crypto'
import { db } from '../db/client'
import { requireAuth } from '../middleware/auth'
import { validate, validateParams } from '../middleware/validate'
import { hashPassword, revokeAllSessionsAndMarkCredentialsChanged } from '../services/auth'
import { asyncRoute } from '../utils/asyncHandler'
import { uuidIdParamSchema } from '../schemas/params.schema'

export const adminRouter = Router()

adminRouter.use(requireAuth(['admin']))

const createUserSchema = z.object({
  username: z.string().min(1).max(64),
  password: z.string().min(8),
  role: z.enum(['admin', 'operator', 'viewer']),
})

const updateUserSchema = z.object({
  username: z.string().min(1).max(64).optional(),
  password: z.string().min(8).optional(),
  role: z.enum(['admin', 'operator', 'viewer']).optional(),
})

// GET /api/admin/users
adminRouter.get('/users', asyncRoute(async (_req, res) => {
  const users = await db
    .selectFrom('users')
    .select(['id', 'username', 'role', 'created_at', 'updated_at'])
    .orderBy('created_at', 'asc')
    .execute()
  res.json(users.map(u => ({ id: u.id, username: u.username, role: u.role, createdAt: u.created_at, updatedAt: u.updated_at })))
}))

// POST /api/admin/users
adminRouter.post('/users', validate(createUserSchema), asyncRoute(async (req, res) => {
  const { username, password, role } = req.body as z.infer<typeof createUserSchema>
  const existing = await db
    .selectFrom('users')
    .select('id')
    .where('username', '=', username)
    .executeTakeFirst()
  if (existing) {
    res.status(409).json({ error: 'Username already exists' })
    return
  }
  const passwordHash = await hashPassword(password)
  const id = randomUUID()
  const now = new Date().toISOString()
  await db
    .insertInto('users')
    .values({ id, username, password_hash: passwordHash, role, created_at: now, updated_at: now, credentials_changed_at: null, next_attempt_at: null })
    .execute()
  res.status(201).json({ id, username, role, createdAt: now, updatedAt: now })
}))

// PUT /api/admin/users/:id
adminRouter.put('/users/:id', validateParams(uuidIdParamSchema), validate(updateUserSchema), asyncRoute(async (req, res) => {
  const { id } = req.params
  const updates = req.body as z.infer<typeof updateUserSchema>
  const actor = req.user!

  // Prevent admin from downgrading themselves
  if (actor.id === id && updates.role && updates.role !== 'admin') {
    res.status(400).json({ error: 'Cannot downgrade your own admin role' })
    return
  }

  // Un admin ne peut pas réinitialiser son propre mot de passe via ce endpoint tiers (aucune
  // vérification de l'ancien mot de passe ici, à la différence de POST /api/auth/password) -
  // doit passer par le flux self-service. Aucune écriture en base avant ce rejet.
  if (actor.id === id && updates.password) {
    res.status(400).json({ error: 'Cannot reset your own password here - use POST /api/auth/password' })
    return
  }

  const target = await db
    .selectFrom('users')
    .select(['id', 'username', 'role'])
    .where('id', '=', id)
    .executeTakeFirst()
  if (!target) {
    res.status(404).json({ error: 'User not found' })
    return
  }

  const values: Record<string, string | number> = { updated_at: new Date().toISOString() }
  if (updates.username) values['username'] = updates.username
  if (updates.role) values['role'] = updates.role
  if (updates.password) values['password_hash'] = await hashPassword(updates.password)

  // Révocation de session au changement de mot de passe/rôle (finding #2, audit 2026-07-27).
  // Atomicité obligatoire, pas une question de style : si la révocation de `user_sessions`
  // échouait après que `credentials_changed_at` a déjà été posé, un refresh_token volé et non
  // révoqué produirait un nouvel access_token avec un `iat` postérieur - qui passerait le check
  // du middleware sans problème. Pas d'exception pour l'acteur courant, y compris
  // auto-modification (décision produit assumée). revokeAllSessionsAndMarkCredentialsChanged
  // (backend/services/auth.ts) est appelée DANS cette même transaction, pas après, pour
  // préserver exactement cette garantie.
  const revokesSessions = Boolean(updates.password || updates.role)

  await db.transaction().execute(async trx => {
    await trx.updateTable('users').set(values).where('id', '=', id).execute()
    if (revokesSessions) {
      await revokeAllSessionsAndMarkCredentialsChanged(trx, id)
    }
  })

  const updated = await db
    .selectFrom('users')
    .select(['id', 'username', 'role', 'created_at', 'updated_at'])
    .where('id', '=', id)
    .executeTakeFirstOrThrow()
  res.json({ id: updated.id, username: updated.username, role: updated.role, createdAt: updated.created_at, updatedAt: updated.updated_at })
}))

// DELETE /api/admin/users/:id
adminRouter.delete('/users/:id', validateParams(uuidIdParamSchema), asyncRoute(async (req, res) => {
  const { id } = req.params
  const actor = req.user!

  if (actor.id === id) {
    res.status(400).json({ error: 'Cannot delete your own account' })
    return
  }

  const target = await db
    .selectFrom('users')
    .select(['id', 'role'])
    .where('id', '=', id)
    .executeTakeFirst()
  if (!target) {
    res.status(404).json({ error: 'User not found' })
    return
  }

  // Prevent deleting the last admin
  if (target.role === 'admin') {
    const adminCount = await db
      .selectFrom('users')
      .select(eb => eb.fn.countAll<number>().as('count'))
      .where('role', '=', 'admin')
      .executeTakeFirstOrThrow()
    if (Number(adminCount.count) <= 1) {
      res.status(400).json({ error: 'Cannot delete the last admin account' })
      return
    }
  }

  await db.deleteFrom('users').where('id', '=', id).execute()
  res.json({})
}))

// GET /api/admin/sessions
adminRouter.get('/sessions', asyncRoute(async (_req, res) => {
  const now = new Date().toISOString()
  const sessions = await db
    .selectFrom('user_sessions')
    .innerJoin('users', 'users.id', 'user_sessions.user_id')
    .select([
      'user_sessions.id',
      'user_sessions.user_id',
      'users.username',
      'user_sessions.created_at',
      'user_sessions.expires_at',
      'user_sessions.revoked_at',
    ])
    .where('user_sessions.revoked_at', 'is', null)
    .where('user_sessions.expires_at', '>', now)
    .orderBy('user_sessions.created_at', 'desc')
    .execute()
  res.json(
    sessions.map(s => ({
      id: s.id,
      userId: s.user_id,
      username: s.username,
      createdAt: s.created_at,
      expiresAt: s.expires_at,
    }))
  )
}))

// DELETE /api/admin/sessions/:id
adminRouter.delete('/sessions/:id', validateParams(uuidIdParamSchema), asyncRoute(async (req, res) => {
  const { id } = req.params
  const session = await db
    .selectFrom('user_sessions')
    .select('id')
    .where('id', '=', id)
    .executeTakeFirst()
  if (!session) {
    res.status(404).json({ error: 'Session not found' })
    return
  }
  await db
    .updateTable('user_sessions')
    .set({ revoked_at: new Date().toISOString() })
    .where('id', '=', id)
    .execute()
  res.json({})
}))
