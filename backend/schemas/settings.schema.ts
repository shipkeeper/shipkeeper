import cron from 'node-cron'
import { z } from 'zod'

export const settingsSchema = z.object({
  cron: z.string().refine(v => cron.validate(v), { message: 'Expression cron invalide' }),
  logRetention: z.number().int().min(1).max(3650),
  staleRetryMaxAttempts: z.number().int().min(1).max(1000),
  notifications: z.object({
    // Serveur et topic ntfy viennent de l'env (NTFY_URL / NTFY_TOPIC) : seul le toggle est
    // une préférence. strict() refuse url/topic plutôt que de les ignorer en silence.
    ntfy: z.object({
      enabled: z.boolean(),
    }).strict(),
  }).strict(),
})

export type Settings = z.infer<typeof settingsSchema>

// Un schéma dédié par bloc Paramètres - pas de validation partagée entre blocs,
// chaque route /api/settings/<bloc> ne doit accepter que ses propres champs.
export const notificationsUpdateSchema = z.object({
  notifications: settingsSchema.shape.notifications,
}).strict()
export type NotificationsUpdate = z.infer<typeof notificationsUpdateSchema>

export const schedulerUpdateSchema = z.object({
  cron: settingsSchema.shape.cron,
}).strict()
export type SchedulerUpdate = z.infer<typeof schedulerUpdateSchema>

export const staleRecheckUpdateSchema = z.object({
  staleRetryMaxAttempts: settingsSchema.shape.staleRetryMaxAttempts,
}).strict()
export type StaleRecheckUpdate = z.infer<typeof staleRecheckUpdateSchema>

export const logsUpdateSchema = z.object({
  logRetention: settingsSchema.shape.logRetention,
}).strict()
export type LogsUpdate = z.infer<typeof logsUpdateSchema>
