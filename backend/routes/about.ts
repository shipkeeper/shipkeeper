import { Router } from 'express'
import { env } from '../config/env'

export const aboutRouter = Router()

// Version de ShipKeeper (sidebar, page Compte). Réservée aux utilisateurs connectés, tous rôles : montée après la garde
// globale de /api (backend/index.ts). Jamais dans le bundle frontend (public, servi avant la connexion), ni sur
// /health ou /api/config/public : la version d'une instance aide à cibler une faille connue.
aboutRouter.get('/about', (_req, res) => {
  res.json({ version: env.SHIPKEEPER_VERSION })
})
