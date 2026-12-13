import { z } from 'zod'

// users.id généré en randomUUID() (backend/routes/admin.ts, `const id = randomUUID()`).
// user_sessions.id généré en randomUUID() via generateSessionId() (backend/services/auth.ts)
// et posé à l'insert dans backend/routes/auth.ts
// (`.insertInto('user_sessions').values({ id: sessionId, ... })`).
// Les deux colonnes sont TEXT PRIMARY KEY en base (0001_initial_schema.sql), jamais un
// entier auto-incrémenté.
export const uuidIdParamSchema = z.object({
  id: z.string().uuid(),
})

// deploy_jobs.id généré en randomUUID() (backend/services/deployQueue.ts, `const jobId = randomUUID()`).
export const jobIdParamSchema = z.object({
  jobId: z.string().uuid(),
})

// L'id de stack vient de Portainer (identifiant numérique dans son API), pas de la BDD
// ShipKeeper - jamais un uuid.
export const numericIdParamSchema = z.object({
  id: z.string().regex(/^\d+$/, 'must be a numeric id'),
})
