import type { TFunction } from 'i18next'

export function actorLabel(t: TFunction, actor: string | null): string {
  if (actor === null) return t('logs.actorUnavailable')
  if (actor === 'Scheduler') return t('logs.actorScheduler')
  if (actor === 'Système') return t('logs.actorSystem')
  return actor
}
