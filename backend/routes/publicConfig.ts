import { Router } from 'express'
import type { Request, Response } from 'express'
import { env } from '../config/env'

export const publicConfigRouter = Router()

// Public, aucune donnée sensible - sert uniquement de défaut d'affichage avant tout
// choix explicite de langue côté navigateur (cf. frontend/src/i18n/index.ts).
publicConfigRouter.get('/api/config/public', (_req: Request, res: Response) => {
  res.json({ defaultLanguage: env.DEFAULT_LANGUAGE })
})
