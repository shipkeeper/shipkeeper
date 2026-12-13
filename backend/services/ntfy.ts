import { db } from '../db/client'
import { env, isNtfyConfigured } from '../config/env'
import { logger } from '../logger'
import { errorRef } from '../errors/catalog'
import { describeError } from '../lib/describeError'
import { errorMessage } from '../lib/errorMessage'
import { NOTIFICATION_TEXTS, type NotificationTexts } from '../i18n/notifications'

export type NtfyStatus = 'connected' | 'error' | 'not_configured'

const NTFY_REQUEST_TIMEOUT_MS = 5_000

interface NtfyConfig {
  url: string
  topic: string
  token: string | undefined
}

// Serveur et topic viennent uniquement de l'environnement (NTFY_URL / NTFY_TOPIC,
// docs/configuration.md) : null si l'une des deux manque, ce qui vaut « non configuré ».
// NTFY_TOKEN est optionnel (serveur sans contrôle d'accès).
function getNtfyConfig(): NtfyConfig | null {
  if (!isNtfyConfigured(env)) return null
  return { url: env.NTFY_URL, topic: env.NTFY_TOPIC, token: env.NTFY_TOKEN }
}

function authHeaders(config: NtfyConfig): Record<string, string> {
  return config.token ? { Authorization: `Bearer ${config.token}` } : {}
}

// Préférence utilisateur (toggle Paramètres > Notifications) : conditionne l'envoi, pas le statut.
async function isNtfyEnabled(): Promise<boolean> {
  const row = await db
    .selectFrom('preferences')
    .select('value')
    .where('key', '=', 'notifications.ntfy.enabled')
    .executeTakeFirst()
  return row?.value === 'true'
}

async function getSendableConfig(): Promise<NtfyConfig | null> {
  const config = getNtfyConfig()
  if (!config || !(await isNtfyEnabled())) return null
  return config
}

// Publication JSON : POST sur l'URL racine, topic dans le corps - un JSON posté sur
// /<topic> serait publié tel quel comme texte du message (https://docs.ntfy.sh/publish/#publish-as-json).
async function publish(config: NtfyConfig, title: string, message: string, tags?: string[]): Promise<void> {
  const body: Record<string, unknown> = { topic: config.topic, title, message }
  if (tags && tags.length > 0) body['tags'] = tags

  const response = await fetch(config.url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders(config) },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(NTFY_REQUEST_TIMEOUT_MS),
  })

  if (!response.ok) {
    throw new Error(`ntfy request failed: ${response.status.toString()}`)
  }
}

export interface ScanNotificationEnvironment {
  name: string
  // offline : environnement Portainer hors ligne ; unreachable : stacks illisibles.
  // Dans les deux cas l'environnement n'a PAS été sondé.
  status: 'scanned' | 'offline' | 'unreachable'
  // Stacks au statut « Mise à jour disponible » - le compteur « Mises à jour » du tableau de
  // bord filtré sur cet environnement (calcul partagé, services/stackView.ts).
  stacksToHoist: number
  // Images à mettre à jour dans ces stacks, comptées comme les lignes du tableau de bord.
  imagesToUpdate: number
  errors: number
}

// Langue des notifications = DEFAULT_LANGUAGE (la langue de l'UI est un choix par navigateur,
// inconnu du serveur).
function texts(): NotificationTexts {
  return NOTIFICATION_TEXTS[env.DEFAULT_LANGUAGE]
}

function formatEnvironmentLine(t: NotificationTexts, e: ScanNotificationEnvironment): string {
  if (e.status === 'offline') return t.environmentOffline(e.name)
  if (e.status === 'unreachable') return t.environmentUnreachable(e.name)
  return t.environmentScanned(e.name, e.stacksToHoist, e.imagesToUpdate, e.errors)
}

// Une notification par exécution de runScan, envoyée même sans mise à jour : elle prouve que
// le sondage a tourné. Les environnements non sondés sont signalés dès la 2e ligne, pour
// qu'un « 0 mise à jour » ne masque jamais un environnement hors ligne.
// Ne lève jamais (appel fire-and-forget depuis le scanner).
export async function sendScanNotification(params: {
  stacksToHoist: number
  imagesToUpdate: number
  environments: ScanNotificationEnvironment[]
}): Promise<void> {
  try {
    const config = await getSendableConfig()
    if (!config) return

    const t = texts()
    const notScanned = params.environments.filter(e => e.status !== 'scanned').length
    const lines = [t.scanSummary(params.stacksToHoist, params.imagesToUpdate)]
    if (notScanned > 0) lines.push(t.notScannedWarning(notScanned))
    lines.push(...params.environments.map(e => formatEnvironmentLine(t, e)))

    const tag = notScanned > 0 ? 'warning' : params.stacksToHoist > 0 ? 'arrow_up' : 'white_check_mark'
    await publish(config, t.scanTitle, lines.join('\n'), [tag, 'docker'])
  } catch (err) {
    logger.warn({ err: errorMessage(err), cause: describeError(err) }, `ntfy sendScanNotification failed ${errorRef('E011')}`)
  }
}

export type ScanFailureReason =
  | { kind: 'unreachable' }
  | { kind: 'auth' }
  | { kind: 'http'; status: number }

// Le sondage n'a pas pu lister les environnements Portainer : aucun n'a été sondé. Distincte de
// « Sondage terminé : 0 mise à jour », qui prouverait à tort que le sondage a tourné.
// Ne lève jamais (appel fire-and-forget depuis le scanner).
export async function sendScanFailedNotification(reason: ScanFailureReason): Promise<void> {
  try {
    const config = await getSendableConfig()
    if (!config) return

    const t = texts()
    const message =
      reason.kind === 'auth' ? t.scanFailedAuth
        : reason.kind === 'http' ? t.scanFailedHttp(reason.status)
          : t.scanFailedUnreachable
    await publish(config, t.scanFailedTitle, message, ['rotating_light', 'docker'])
  } catch (err) {
    logger.warn({ err: errorMessage(err), cause: describeError(err) }, `ntfy sendScanFailedNotification failed ${errorRef('E011')}`)
  }
}

// Ne lève jamais : appelée en fire-and-forget par deployQueue, un échec (base, réseau,
// refus du serveur) est journalisé en E011 sans jamais toucher au job.
export async function sendDeployNotification(params: {
  stackName: string
  status: 'success' | 'error' | 'unknown' | 'interrupted'
}): Promise<void> {
  try {
    const config = await getSendableConfig()
    if (!config) return

    const t = texts()
    if (params.status === 'success') {
      await publish(config, t.deploySuccessTitle, t.deploySuccess(params.stackName), ['anchor', 'docker'])
    } else if (params.status === 'unknown') {
      await publish(config, t.deployUnknownTitle, t.deployUnknown(params.stackName), ['grey_question', 'docker'])
    } else if (params.status === 'interrupted') {
      await publish(config, t.deployInterruptedTitle, t.deployInterrupted(params.stackName), ['pause_button', 'docker'])
    } else {
      await publish(config, t.deployFailureTitle, t.deployFailure(params.stackName), ['x', 'docker'])
    }
  } catch (err) {
    logger.warn({ err: errorMessage(err), cause: describeError(err) }, `ntfy sendDeployNotification failed ${errorRef('E011')}`)
  }
}

async function checkReachability(config: NtfyConfig): Promise<NtfyStatus> {
  const response = await fetch(config.url, {
    method: 'HEAD',
    signal: AbortSignal.timeout(NTFY_REQUEST_TIMEOUT_MS),
  })
  return response.ok || response.status === 405 ? 'connected' : 'error'
}

// Avec un token : GET /v1/account valide le token sans rien publier. Le serveur ntfy rejette
// un token invalide en 401 avant tout handler (server/server_auth.go, maybeAuthenticate) ; sans
// contrôle d'accès côté serveur, le token est ignoré et l'endpoint répond 200 en anonyme - le
// statut reste « Connecté », la publication fonctionnant sans authentification. Ne vérifie PAS
// le droit d'écriture sur le topic : un droit manquant n'apparaît qu'à l'envoi (E011).
// 404 = serveur antérieur à l'API /v1 : on retombe sur le simple test de joignabilité.
async function checkToken(config: NtfyConfig): Promise<NtfyStatus> {
  const response = await fetch(`${config.url.replace(/\/+$/, '')}/v1/account`, {
    headers: authHeaders(config),
    signal: AbortSignal.timeout(NTFY_REQUEST_TIMEOUT_MS),
  })
  if (response.ok) return 'connected'
  if (response.status === 404) return checkReachability(config)
  logger.warn({ status: response.status }, `ntfy token check rejected ${errorRef('E011')}`)
  return 'error'
}

export async function checkNtfyConnectivity(): Promise<NtfyStatus> {
  const config = getNtfyConfig()
  if (!config) return 'not_configured'

  try {
    return config.token ? await checkToken(config) : await checkReachability(config)
  } catch (err) {
    logger.warn({ err: errorMessage(err), cause: describeError(err) }, `ntfy connectivity check failed ${errorRef('E011')}`)
    return 'error'
  }
}
