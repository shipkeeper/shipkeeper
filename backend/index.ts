import { env, isDockerhubConfigured } from './config/env'
import { logger } from './logger'
import { runMigrations } from './db/client'
import { backupDatabaseBeforeMigration } from './db/backup'
import { restrictDbFilePermissions } from './db/filePermissions'
import { errorRef } from './errors/catalog'
import express from 'express'
import { securityHeaders } from './middleware/security'
import cors from 'cors'
import cookieParser from 'cookie-parser'
import { authLimiter, apiLimiter, TRUST_PROXY } from './middleware/rateLimit'
import { healthRouter } from './routes/health'
import { publicConfigRouter } from './routes/publicConfig'
import { authRouter } from './routes/auth'
import { adminRouter } from './routes/admin'
import { environmentsRouter } from './routes/environments'
import { stacksRouter } from './routes/stacks'
import { imagesRouter } from './routes/images'
import { jobsRouter } from './routes/jobs'
import { settingsRouter } from './routes/settings'
import { logsRouter } from './routes/logs'
import { aboutRouter } from './routes/about'
import { scanRouter } from './routes/scan'
import { portainerRouter } from './routes/portainer'
import { requireAuth } from './middleware/auth'
import { errorHandler } from './middleware/errorHandler'
import { initSetupToken } from './services/setupToken'
import { refreshPortainerStatus, startPortainerStatusMonitor } from './services/portainerStatus'
import { initDeployQueue } from './services/deployQueue'
import { initScheduler } from './services/scheduler'
import { initStaleRecheckCron } from './services/staleRecheck'
import { LLM_SUMMARIES_ENABLED } from '../shared/features'
import * as path from 'path'

const missingNtfyVars = (['NTFY_URL', 'NTFY_TOPIC'] as const).filter(key => !env[key])

// Presence-only checks, no network call - these services (or their absence) are already
// probed lazily elsewhere (GET /api/health/status). Not documented as a requirement
// anywhere; a product decision to surface unconfigured optional services at startup rather
// than let an operator discover it later. Kept as a table rather than one `if` per service
// so a new optional service is a one-line addition, not a copy-pasted block.
const STARTUP_WARNINGS: { missing: () => boolean; message: string }[] = [
  {
    // Non-fatal - the safest default (false, cookies not marked Secure, CSP/HSTS relaxed for
    // HTTP direct) already applies, this only surfaces the choice made on the operator's behalf
    // so an HTTPS deployment (behind Caddy or similar) notices it should set
    // EXTERNAL_TLS_ENABLED=true rather than discovering it via a silently-dropped Set-Cookie.
    // Same wording as the Operator/Admin login toast (frontend/src/i18n/en.json).
    missing: () => !env.EXTERNAL_TLS_ENABLED_EXPLICIT,
    message:
      'EXTERNAL_TLS_ENABLED is not configured - authentication cookies are not marked Secure by default. If ShipKeeper is served over HTTPS, set EXTERNAL_TLS_ENABLED=true.',
  },
  // ntfy needs both variables (backend/services/ntfy.ts) - a partial configuration names the
  // missing one instead of reporting ntfy as entirely unconfigured.
  {
    missing: () => missingNtfyVars.length > 0,
    message:
      missingNtfyVars.length === 2
        ? 'ntfy is not configured - notifications disabled. Set NTFY_URL and NTFY_TOPIC to enable them.'
        : `ntfy is partially configured - ${missingNtfyVars.join(', ')} is missing, notifications disabled. Set ${missingNtfyVars.join(', ')} to enable them.`,
  },
  // Résumés LLM et Airflow retirés de la V1 (V1, T11) : aucun avertissement, variables présentes ou non.
  // Code dormant : l'avertissement LLM revient avec LLM_SUMMARIES_ENABLED (shared/features.ts).
  {
    missing: () => LLM_SUMMARIES_ENABLED && !env.LLM_PLATFORM,
    message: 'LLM is not configured - AI summaries disabled. Set LLM_PLATFORM to enable them.',
  },
  {
    missing: () => env.PORTAINER_MIN_VERSION_IGNORED,
    message:
      'PORTAINER_MIN_VERSION is no longer used and is ignored - the minimum Portainer version is built into ShipKeeper. Remove it from your .env or docker-compose.',
  },
  // Valeur jamais reprise dans le message : elle vient de l'environnement du conteneur, pas de ShipKeeper.
  {
    missing: () => env.SHIPKEEPER_VERSION_INVALID,
    message: 'SHIPKEEPER_VERSION invalide, remplacée par dev',
  },
  {
    missing: () => !isDockerhubConfigured(env),
    message:
      'DockerHub credentials not configured - anonymous rate limit applies. Set DOCKERHUB_USERNAME and DOCKERHUB_TOKEN to raise it.',
  },
]

// Séparé de main() pour être testable sans déclencher les effets de bord du démarrage
// (migrations, backup, chmod, connectivité Portainer...) - backend/__tests__/index.integration.test.ts
// instancie cette factory directement pour vérifier la frontière public/protégé réelle.
export function createApp(frontendDist = path.join(__dirname, '../public')): express.Express {
  const app = express()
  // Avant tout middleware : req.ip, clé des limiteurs, en dépend (middleware/rateLimit.ts).
  app.set('trust proxy', [...TRUST_PROXY])

  app.use(securityHeaders)

  const allowedOrigins = env.ALLOWED_ORIGINS
    ? env.ALLOWED_ORIGINS.split(',').map(o => o.trim())
    : false
  app.use(cors({ origin: allowedOrigins, credentials: true }))

  app.use(express.json())
  app.use(cookieParser())

  app.use('/api/auth/login', authLimiter)
  app.use('/api/auth/setup', authLimiter)
  app.use('/api/auth/password', authLimiter)
  app.use('/api', apiLimiter)

  // Public routes
  app.use(healthRouter)
  app.use(publicConfigRouter)
  app.use('/api/auth', authRouter)

  // All /api/* routes except /api/auth/* require authentication. Segment-exact match
  // (not a bare prefix) - a future route like /api/authorize-x must NOT be swept into the
  // public exclusion just because it starts with the same 5 characters as "/auth".
  app.use('/api', (req, res, next) => {
    if (req.path === '/auth' || req.path.startsWith('/auth/')) return next()
    return requireAuth()(req, res, next)
  })

  app.use('/api/admin', adminRouter)
  app.use('/api/environments', environmentsRouter)
  app.use('/api', stacksRouter)
  app.use('/api', imagesRouter)
  app.use('/api', jobsRouter)
  app.use('/api/settings', settingsRouter)
  app.use('/api', logsRouter)
  app.use('/api', scanRouter)
  app.use('/api', portainerRouter)
  app.use('/api', aboutRouter)

  if (env.NODE_ENV === 'production') {
    app.use(express.static(frontendDist))
    app.get('*', (_req, res) => {
      res.sendFile(path.join(frontendDist, 'index.html'))
    })
  }

  // Toujours en dernier : erreurs de l'analyseur de corps et erreurs non gérées des routes (middleware/errorHandler.ts).
  app.use(errorHandler)

  return app
}

async function main() {
  for (const { missing, message } of STARTUP_WARNINGS) {
    if (missing()) logger.warn(message)
  }

  await backupDatabaseBeforeMigration()
  await runMigrations()
  // Defense in depth, not a nominal-path fix: createDatabase()'s own call already leaves
  // -wal/-shm at 0600 in practice, because SQLite creates them inheriting the main .db
  // file's mode (already 0600 by then) rather than the process umask - verified empirically,
  // but that's an implementation detail of SQLite's unix VFS, not a documented guarantee.
  // This second call is what actually secures -wal/-shm if that inheritance behavior ever
  // changes, or if the first restrictDbFilePermissions() call silently failed (WARN, non-fatal).
  restrictDbFilePermissions(env.DB_PATH)
  await initSetupToken()
  // Portainer injoignable, clé refusée ou version trop ancienne : ShipKeeper démarre quand même,
  // en mode dégradé (bandeau, hissage refusé) - jamais de process.exit, donc pas de boucle de
  // redémarrage. Premier résultat en cache avant app.listen(), puis revérification périodique.
  await refreshPortainerStatus()
  startPortainerStatusMonitor()
  await initDeployQueue()
  await initScheduler()
  initStaleRecheckCron()

  const app = createApp()

  app.listen(env.PORT, () => {
    logger.info(`ShipKeeper ready on port ${env.PORT}`)
  })
}

main().catch((err: unknown) => {
  logger.fatal({ err }, `Fatal error during startup ${errorRef('E013')}`)
  process.exit(1)
})
