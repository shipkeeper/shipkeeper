import { db } from './db/client'
import { migrateOnly } from './db/migrateOnly'
import { logger } from './logger'

// Point d'entrée de la répétition d'une migration (docs/dev/migration-rehearsal.md) :
// node dist/backend/migrate-only.js. Code de sortie 0 seulement si toutes les migrations sont appliquées et
// que integrity_check rend « ok » après.
async function main(): Promise<void> {
  const { after } = await migrateOnly()
  await db.destroy()
  if (after.integrityCheck.length !== 1 || after.integrityCheck[0] !== 'ok') {
    logger.fatal({ integrityCheck: after.integrityCheck }, 'Migrations only: integrity_check failed after migrations')
    process.exit(1)
  }
}

main().catch((err: unknown) => {
  logger.fatal({ err }, 'Migrations only: unexpected failure')
  process.exit(1)
})
