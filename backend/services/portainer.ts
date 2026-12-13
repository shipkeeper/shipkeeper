import semver from 'semver'
import { Agent, fetch as undiciFetch, type Dispatcher } from 'undici'
import { z } from 'zod'
import { env } from '../config/env'
import { logger } from '../logger'
import { errorRef } from '../errors/catalog'
import { describeError, type ErrorCauseInfo } from '../lib/describeError'
import { errorMessage } from '../lib/errorMessage'
import { isPortainerVersionCompatible } from './portainerCompatibility'
import { StacksReadError } from '../lib/stacksReadError'
import { StackDeployConflictError } from '../lib/stackDeployConflictError'
import { PortainerHttpError, RedeployResponseUnreadableError, isPortainerErrorBody } from '../lib/portainerHttpError'
import type { PortainerEnvironment } from '../../shared/types'

// PORTAINER_API_KEY read here only - never exported
const PORTAINER_API_KEY = process.env['PORTAINER_API_KEY'] ?? ''

interface PortainerEndpointRaw {
  Id: number
  Name: string
  Status: number
  // Env intentionally omitted - stripped before use
}

export interface PortainerStackRaw {
  Id: number
  Name: string
  EndpointId: number
  Status: number
  // Lus uniquement pour leur présence (isGitManaged) : ils peuvent contenir l'URL du dépôt et un
  // identifiant. Jamais copiés, loggés ni exposés.
  GitConfig?: unknown
  AutoUpdate?: unknown
  // Env intentionally omitted - stripped before use
}

export interface PortainerStackFile {
  StackFileContent: string
}

export interface DiscoveredService {
  // Id du conteneur (containers/json) : nouveau à chaque recréation. Un hissage (pullImage) recrée tous
  // les conteneurs de la stack à partir de Portainer 2.36, seulement ceux dont l'image ou la configuration
  // change avant (docs/portainer-compatibility.md, « Recréation des conteneurs par pullImage »).
  containerId: string
  containerName: string
  image: string
  imageId: string
  digest: string | null
  state: string
  // com.docker.compose.service label - verified reliable even when the container also has
  // a custom container_name (host-b, host-c arr-stack). Used to map a dangling/digest-only
  // image back to its declared `image:` in the stack's compose file. Never logged in full
  // alongside the rest of Labels (which can contain host paths, e.g. desktop.docker.io/binds/*).
  composeService?: string
}

export interface DiscoveredStack {
  name: string
  environmentId: number
  portainerStackId: number | null
  isManaged: boolean
  gitManaged: boolean
  services: DiscoveredService[]
}

// Même critère pour griser HISSER (liste des stacks) et pour la garde E019 (relecture avant le PUT).
function isGitManaged(stack: { GitConfig?: unknown; AutoUpdate?: unknown }): boolean {
  return stack.GitConfig != null || stack.AutoUpdate != null
}

interface PortainerContainerRaw {
  Image: string
  ImageID: string
}

interface PortainerContainerFullRaw {
  Id: string
  Names: string[]
  Image: string
  ImageID: string
  State: string
  Labels: Record<string, string>
  ImageManifestDescriptor?: { digest: string }
}

// Nom d'une erreur pour un journal, jamais son message (qui peut citer un corps de réponse).
function errorName(err: unknown): string {
  return err instanceof Error ? err.name : typeof err
}

function stripEnv<T extends object>(obj: T): Omit<T, 'Env'> {
  const { Env: _env, ...rest } = obj as T & { Env?: unknown }
  return rest
}

interface PortainerRequestOptions {
  method?: 'GET' | 'PUT'
  body?: string
  signal?: AbortSignal
  // Agent undici aux délais dédiés (PUT de redéploiement) : la requête part alors par le fetch du paquet
  // undici, qui accepte son propre Agent tel quel, comme dans registryClients/ociClient.ts.
  dispatcher?: Dispatcher
}

// Appel brut, sans journalisation : checkPortainer() l'utilise directement, son résultat étant
// journalisé une seule fois par changement d'état (services/portainerStatus.ts).
function rawPortainerFetch(path: string, options: PortainerRequestOptions = {}): Promise<Response> {
  const { dispatcher, ...init } = options
  const url = `${env.PORTAINER_URL}${path}`
  const headers = { 'Content-Type': 'application/json', 'X-API-Key': PORTAINER_API_KEY }
  return dispatcher === undefined
    ? fetch(url, { ...init, headers })
    : undiciFetch(url, { ...init, headers, dispatcher })
}

// Une panne réseau et un 401 ne sont journalisés ici qu'en warn, sans code d'erreur : l'état
// Portainer (injoignable E001, clé refusée E002) est journalisé en error une seule fois par
// changement d'état par services/portainerStatus.ts, pas à chaque appel.
// Renvoie la réponse 2xx sans en lire le corps : à l'appelant de le lire (portainerFetch, ou le PUT de
// redeployStack, dont le corps contient Env et ne doit passer que par un schéma).
async function portainerRequest(path: string, options?: PortainerRequestOptions): Promise<Response> {
  const url = `${env.PORTAINER_URL}${path}`
  let response: Response

  try {
    response = await rawPortainerFetch(path, options)
  } catch (err) {
    logger.warn({ url, err: errorMessage(err), cause: describeError(err) }, 'Portainer network error')
    throw err
  }

  // Corps d'une réponse d'erreur, lu une fois : son origine (Portainer ou intermédiaire) est établie sur le corps
  // brut. Lecture impossible : corps absent, donc pas de Portainer (issue inconnue pour un PUT), cause journalisée
  // par son nom seulement.
  const readErrorBody = async (): Promise<string | undefined> => {
    try {
      return await response.text()
    } catch (err) {
      logger.warn({ url, status: response.status, errName: errorName(err) }, 'Portainer error response body unreadable - origin not established')
      return undefined
    }
  }
  const contentType = (): string | null => {
    try {
      return response.headers.get('content-type')
    } catch (err) {
      logger.warn({ url, status: response.status, errName: errorName(err) }, 'Portainer error response Content-Type unreadable - origin not established')
      return null
    }
  }

  if (response.status === 401) {
    // Corps jamais journalisé ni attaché : seule son origine est retenue.
    const raw = await readErrorBody()
    logger.warn({ url }, 'Portainer rejected the API key (401)')
    throw new PortainerHttpError('PORTAINER_AUTH_FAILED', 401, raw !== undefined && isPortainerErrorBody(contentType(), raw))
  }

  if (!response.ok) {
    // Corps jamais journalisé ni attaché à l'erreur (§3.7, D4), quelle que soit sa forme : details peut citer la
    // sortie de compose, valeurs interpolées hors Env comprises, et une page d'intermédiaire n'a rien à dire du
    // déploiement. Seule son origine est retenue ; le détail d'un échec se lit dans Portainer.
    const raw = await readErrorBody()
    const fromPortainer = raw !== undefined && isPortainerErrorBody(contentType(), raw)
    logger.error({ url, status: response.status, fromPortainer }, 'Portainer request failed')
    throw new PortainerHttpError(`PORTAINER_HTTP_ERROR_${response.status.toString()}`, response.status, fromPortainer)
  }

  return response
}

// Seule lecture du corps JSON d'une réponse Portainer 2xx. Un JSON invalide lève un SyntaxError dont le
// message cite un extrait du corps : liste des stacks et stack (Env), inspection d'image (Config.Env),
// fichier compose, liste des conteneurs. Ce message ne doit atteindre ni une erreur levée, ni un journal,
// ni error_message : erreur reconstruite, sans message ni cause d'origine. Une coupure pendant la lecture
// (TypeError d'undici, cause réseau) ne cite pas le corps et reste propagée telle quelle.
const PORTAINER_INVALID_JSON = 'PORTAINER_INVALID_JSON'
async function readJsonBody(response: Response): Promise<unknown> {
  try {
    return await response.json()
  } catch (err) {
    if (err instanceof SyntaxError) throw new Error(PORTAINER_INVALID_JSON)
    throw err
  }
}

async function portainerFetch<T>(path: string, options?: PortainerRequestOptions): Promise<T> {
  const response = await portainerRequest(path, options)
  return await readJsonBody(response) as T
}

export type PortainerCheckResult =
  | { status: 'ok' | 'too_old'; version: string }
  // httpStatus : réponse de /api/users/me, 401 clé refusée, 403 droits insuffisants.
  | { status: 'auth_failed'; version: string; httpStatus: 401 | 403 }
  // version : lue sur /api/system/status, null si Portainer n'a pas pu la fournir.
  // detail : cause technique (réseau, HTTP, réponse inattendue), pour le log.
  | { status: 'unreachable'; version: string | null; detail: string | ErrorCauseInfo[] }

// Borne chaque appel de la vérification : un hôte qui ne répond pas (paquets ignorés) ne doit
// ni retarder le démarrage au-delà, ni bloquer la vérification périodique.
const PORTAINER_CHECK_TIMEOUT_MS = 10_000

const systemStatusSchema = z.object({ Version: z.string() })

// Vérification seule, sans effet de bord ni journalisation : la décision (log, blocage du
// hissage, mise en cache) appartient à services/portainerStatus.ts. Ne lève jamais.
// Deux appels, en lecture seule (sources : docs/portainer-compatibility.md) :
// 1. GET /api/system/status - public dans Portainer (PublicAccess) : donne la version mais ne
//    vérifie PAS la clé API, une clé invalide y obtient 200.
// 2. GET /api/users/me - AuthenticatedAccess, accessible à tout utilisateur quel que soit son
//    rôle ; une clé invalide y obtient 401. Une seule lecture en base côté Portainer. Le corps
//    (l'utilisateur de la clé) n'est jamais lu. Un 403 est aussi « auth_failed » : Portainer a
//    répondu, la clé est reconnue mais n'a pas les droits nécessaires.
export async function checkPortainer(): Promise<PortainerCheckResult> {
  const timeout = () => ({ signal: AbortSignal.timeout(PORTAINER_CHECK_TIMEOUT_MS) })

  let version: string | null = null
  try {
    const statusResponse = await rawPortainerFetch('/api/system/status', timeout())
    if (!statusResponse.ok) {
      return { status: 'unreachable', version, detail: `GET /api/system/status returned HTTP ${statusResponse.status.toString()}` }
    }
    const parsed = systemStatusSchema.safeParse(await readJsonBody(statusResponse))
    version = parsed.success ? semver.valid(semver.coerce(parsed.data.Version)) : null
    if (version === null) {
      return { status: 'unreachable', version, detail: 'GET /api/system/status returned no valid Version' }
    }

    const authResponse = await rawPortainerFetch('/api/users/me', timeout())
    if (authResponse.status === 401 || authResponse.status === 403) {
      return { status: 'auth_failed', version, httpStatus: authResponse.status }
    }
    if (!authResponse.ok) {
      return { status: 'unreachable', version, detail: `GET /api/users/me returned HTTP ${authResponse.status.toString()}` }
    }

    return { status: isPortainerVersionCompatible(version) ? 'ok' : 'too_old', version }
  } catch (err) {
    return { status: 'unreachable', version, detail: describeError(err) }
  }
}

export async function getEnvironments(): Promise<PortainerEnvironment[]> {
  let endpoints: PortainerEndpointRaw[]

  try {
    endpoints = await portainerFetch<PortainerEndpointRaw[]>('/api/endpoints')
  } catch (err) {
    const msg = errorMessage(err)
    if (msg === 'PORTAINER_AUTH_FAILED') throw err
    return []
  }

  const environments: PortainerEnvironment[] = []

  for (const ep of endpoints) {
    const stripped = stripEnv(ep)
    let stackCount = 0

    try {
      const stacks = await portainerFetch<PortainerStackRaw[]>(
        `/api/stacks?filters={"EndpointID":${stripped.Id.toString()}}`
      )
      stackCount = stacks.length // only .length is read - Env field never accessed
    } catch {
      stackCount = 0
    }

    environments.push({
      id: stripped.Id,
      name: stripped.Name,
      status: stripped.Status,
      url: env.PORTAINER_URL,
      stackCount,
    })
  }

  return environments
}

// Scoped scan support - fetches a single endpoint instead of looping over
// /api/endpoints, so a scan targeted at one environment doesn't pay the cost
// of listing (and counting stacks for) every other environment.
export async function getEnvironment(environmentId: number): Promise<PortainerEnvironment | null> {
  let ep: PortainerEndpointRaw

  try {
    ep = await portainerFetch<PortainerEndpointRaw>(`/api/endpoints/${environmentId.toString()}`)
  } catch (err) {
    const msg = errorMessage(err)
    if (msg === 'PORTAINER_AUTH_FAILED') throw err
    return null
  }

  const stripped = stripEnv(ep)
  let stackCount = 0

  try {
    const stacks = await portainerFetch<PortainerStackRaw[]>(
      `/api/stacks?filters={"EndpointID":${stripped.Id.toString()}}`
    )
    stackCount = stacks.length
  } catch {
    stackCount = 0
  }

  return {
    id: stripped.Id,
    name: stripped.Name,
    status: stripped.Status,
    url: env.PORTAINER_URL,
    stackCount,
  }
}

export interface EnvironmentPlatform {
  architecture: string
  os: string
}

interface PortainerDockerInfoRaw {
  Architecture?: string
  OSType?: string
}

// Docker's `uname -m` values → OCI platform.architecture nomenclature
// (the values used in Docker Hub manifest lists' platform.architecture field)
const ARCH_MAP: Record<string, string> = {
  x86_64: 'amd64',
  aarch64: 'arm64',
}

// Note: /api/endpoints and /api/endpoints/{id} return a summarized snapshot
// with Info fields blanked out. The real values are only available via the
// Docker Engine passthrough at /api/endpoints/{id}/docker/info.
export async function getEnvironmentPlatform(environmentId: number): Promise<EnvironmentPlatform | null> {
  try {
    const info = await portainerFetch<PortainerDockerInfoRaw>(
      `/api/endpoints/${environmentId.toString()}/docker/info`
    )

    const architecture = info.Architecture ? ARCH_MAP[info.Architecture] : undefined

    if (!architecture || info.OSType !== 'linux') {
      logger.warn(
        { environmentId, rawArchitecture: info.Architecture, rawOSType: info.OSType },
        'Could not resolve environment platform - falling back to default (amd64/linux) manifest resolution'
      )
      return null
    }

    return { architecture, os: 'linux' }
  } catch (err) {
    const msg = errorMessage(err)
    if (msg === 'PORTAINER_AUTH_FAILED') throw err
    logger.warn({ environmentId, err: msg }, 'Failed to fetch environment platform info')
    return null
  }
}

export async function getStacksForEnvironment(environmentId: number): Promise<DiscoveredStack[]> {
  // Either read failing makes the environment unreadable (StacksReadError): without the stacks API,
  // every stack would pass as unmanaged - HISSER disabled everywhere, images not compared - the same
  // misleading "0 update" as an empty list. Both reads are independent: run together.
  const read = <T>(path: string, what: string): Promise<T> =>
    portainerFetch<T>(path).catch((err: unknown) => {
      const msg = errorMessage(err)
      logger.warn({ environmentId, err: msg, cause: describeError(err) }, `Failed to get ${what}`)
      throw new StacksReadError(environmentId, msg)
    })
  const [containers, rawStacks] = await Promise.all([
    // Source 2 (primary) - containers grouped by com.docker.compose.project label
    read<PortainerContainerFullRaw[]>(`/api/endpoints/${environmentId.toString()}/docker/containers/json?all=true`, 'containers for stack discovery'),
    // Source 1 (secondary) - stacks API for portainerStackId and gitManaged only
    read<PortainerStackRaw[]>(`/api/stacks?filters={"EndpointID":${environmentId.toString()}}`, 'Portainer stacks'),
  ])

  const containerGroups = new Map<string, PortainerContainerFullRaw[]>()
  for (const container of containers) {
    const project = container.Labels['com.docker.compose.project']
    if (!project) continue
    const group = containerGroups.get(project) ?? []
    group.push(container)
    containerGroups.set(project, group)
  }

  // stripEnv() mandatory - stacks API includes Env
  const stackMap = new Map<string, { id: number; gitManaged: boolean }>()
  for (const raw of rawStacks) {
    const stripped = stripEnv(raw) as PortainerStackRaw
    stackMap.set(stripped.Name, { id: stripped.Id, gitManaged: isGitManaged(stripped) })
  }

  // Merge
  const result: DiscoveredStack[] = []

  for (const [projectName, containers] of containerGroups) {
    const portainerStack = stackMap.get(projectName)
    const portainerStackId = portainerStack?.id ?? null
    const services: DiscoveredService[] = containers.map(c => ({
      containerId: c.Id,
      containerName: c.Names[0]?.replace(/^\//, '') ?? '',
      image: c.Image,
      imageId: c.ImageID,
      digest: c.ImageManifestDescriptor?.digest ?? null,
      state: c.State,
      composeService: c.Labels['com.docker.compose.service'],
    }))

    result.push({
      name: projectName,
      environmentId,
      portainerStackId,
      isManaged: portainerStackId !== null,
      gitManaged: portainerStack?.gitManaged ?? false,
      services,
    })
  }

  return result
}

export async function getStackFile(stackId: number): Promise<string> {
  const fileData = await portainerFetch<PortainerStackFile>(`/api/stacks/${stackId.toString()}/file`)
  return fileData.StackFileContent
}

const stackIdentitySchema = z.object({
  Name: z.string().min(1),
  EndpointId: z.number().int().positive(),
})

export interface StackIdentity {
  name: string
  environmentId: number
}

// Identité réelle de la stack visée par un hissage (nom et environnement) : seule source possible,
// rien de tel n'étant accepté du client. L'enjeu de EndpointId : le PUT réécrit stack.EndpointID
// avec la valeur reçue (docs/portainer-compatibility.md). Mêmes erreurs reconstruites que
// readStackStateForRedeploy.
export async function getStackIdentity(stackId: number): Promise<StackIdentity> {
  const id = stackId.toString()
  try {
    const raw = await portainerFetch<object>(`/api/stacks/${id}`)
    const { Name, EndpointId } = stackIdentitySchema.parse(stripEnv(raw))
    return { name: Name, environmentId: EndpointId }
  } catch (err) {
    if (errorMessage(err) === 'PORTAINER_AUTH_FAILED') throw err
    throw new Error(`Unable to read stack ${id} identity from Portainer - hoist aborted, nothing was sent ${errorRef('E018')}`)
  }
}

// État de la stack que PUT /api/stacks/{id} REMPLACE au lieu de le fusionner - vérifié dans le
// code source Portainer 2.27.0 → 2.45.2 (api/http/handler/stacks/stack_update.go) :
//   stack.Env = payload.Env             compose et swarm, toutes versions
//   stack.Option.Prune = payload.Prune  swarm à partir de 2.36, compose à partir de 2.40
// Relu juste avant le PUT et renvoyé tel quel. Toute forme inattendue annule le hissage.
const stackStateSchema = z.object({
  Env: z.array(z.object({ name: z.string(), value: z.string() })).nullable(),
  Option: z.object({ Prune: z.boolean().optional() }).nullable().optional(),
  GitConfig: z.unknown().optional(),
  AutoUpdate: z.unknown().optional(),
  // Relevé sans appel supplémentaire, pour prouver plus tard un déploiement synchrone (UpdateDate changé
  // depuis ce relevé, jamais comparé à l'heure de ShipKeeper). Absent ou illisible : preuve indisponible,
  // le hissage n'est pas annulé pour autant.
  UpdateDate: z.number().int().optional().catch(undefined),
})

type StackState = z.infer<typeof stackStateSchema>

// Exception assumée à « Env filtré avant tout traitement » (docs/dev/security-rules.md) : Env est
// lu ici pour être renvoyé tel quel au PUT, et nulle part ailleurs. Il contient potentiellement
// des secrets : jamais loggé, jamais stocké, jamais attaché à une erreur. Les erreurs levées ici
// sont reconstruites sans message ni cause d'origine - un SyntaxError JSON cite un extrait du
// corps de la réponse, donc potentiellement de Env.
async function readStackStateForRedeploy(stackId: number): Promise<StackState> {
  const id = stackId.toString()
  let raw: unknown
  try {
    raw = await portainerFetch<unknown>(`/api/stacks/${id}`)
  } catch (err) {
    if (errorMessage(err) === 'PORTAINER_AUTH_FAILED') throw err
    throw new Error(
      `Unable to read stack ${id} from Portainer before redeploy - redeploy aborted, nothing was sent ${errorRef('E018')}`
    )
  }

  const parsed = stackStateSchema.safeParse(raw)
  if (!parsed.success) {
    throw new Error(
      `Unexpected stack ${id} shape returned by Portainer - redeploy aborted, nothing was sent ${errorRef('E018')}`
    )
  }

  // Le PUT par fichier détache une stack Git de son dépôt et arrête son auto-update, dans toutes
  // les versions vérifiées (GitConfig = nil jusqu'à 2.39, WorkflowID = 0 + DetachStackArtifact en
  // 2.45) : aucune écriture ne doit partir.
  if (isGitManaged(parsed.data)) {
    throw new Error(
      `Stack ${id} is deployed from Git - a file redeploy would detach it from its repository; redeploy aborted, nothing was sent ${errorRef('E019')}`
    )
  }

  return parsed.data
}

// Délai du PUT de redéploiement (conception B, D3) : au-dessus des 15 min que Portainer ≥ 2.41 accorde
// au déploiement, et de la plupart des pulls sur ≤ 2.40, où la réponse n'arrive qu'à la fin du
// déploiement. Sans lui, undici coupe à 300 s (headersTimeout et bodyTimeout par défaut de son Agent
// global) : faux échec alors que Portainer termine et valide le déploiement. Le signal seul ne suffit
// pas, il ne relève pas les délais de l'Agent : d'où un dispatcher dédié, réservé à ce PUT.
const REDEPLOY_PUT_TIMEOUT_MS = 20 * 60 * 1000
const redeployPutDispatcher = new Agent({
  headersTimeout: REDEPLOY_PUT_TIMEOUT_MS,
  bodyTimeout: REDEPLOY_PUT_TIMEOUT_MS,
})

// Suivi d'un hissage (docs/dev/security-rules.md, « Suivi d'un hissage ») : la réponse du PUT et le
// GET /api/stacks/{id} de suivi sont la stack complète, Env compris. Ils ne passent que par ces schémas,
// limités aux champs lus : z.object écarte toute autre clé, dont Env et DeploymentStatus[].Message (texte
// de l'erreur compose, qui peut citer des valeurs interpolées). Le corps brut n'est ni journalisé, ni
// stocké, ni attaché à une erreur.
const deploymentStatusSchema = z.object({
  Status: z.number().int().optional(),
  DeploymentStatus: z.array(z.object({ Status: z.number().int(), Time: z.number().int() })).nullable().optional(),
})
const stackDeployStatusSchema = deploymentStatusSchema.extend({
  UpdateDate: z.number().int().optional(),
})

export interface DeploymentStatusEntry {
  status: number
  // Secondes Unix, horloge de Portainer.
  time: number
}

export interface DeploymentStatus {
  // 1 active, 2 inactive, 3 en cours de déploiement (≥ 2.41), 4 en échec (≥ 2.41) ; null si absent.
  status: number | null
  // Vide jusqu'à 2.40, qui n'a pas ce champ.
  deploymentStatus: DeploymentStatusEntry[]
}

export interface StackDeployStatus extends DeploymentStatus {
  // Secondes Unix, horloge de Portainer ; null si absent.
  updateDate: number | null
}

export interface RedeployOutcome {
  // UpdateDate relu juste avant le PUT ; null si absent ou illisible.
  updateDateBefore: number | null
  // Réponse 2xx du PUT ; null si sa forme n'est pas celle attendue (le hissage n'échoue pas pour autant).
  response: DeploymentStatus | null
}

function toDeploymentStatus(data: z.infer<typeof deploymentStatusSchema>): DeploymentStatus {
  return {
    status: data.Status ?? null,
    deploymentStatus: (data.DeploymentStatus ?? []).map(entry => ({ status: entry.Status, time: entry.Time })),
  }
}

// Statut de déploiement d'une stack, pour suivre un hissage. Distincte de readStackStateForRedeploy, seule
// lectrice d'Env : rien ici ne lit ni ne renvoie Env. Erreurs reconstruites sans message ni cause d'origine
// (un SyntaxError JSON cite un extrait du corps), sauf PORTAINER_AUTH_FAILED, propagé tel quel.
export async function readStackDeployStatus(stackId: number): Promise<StackDeployStatus> {
  const id = stackId.toString()
  let raw: unknown
  try {
    raw = await portainerFetch<unknown>(`/api/stacks/${id}`)
  } catch (err) {
    if (errorMessage(err) === 'PORTAINER_AUTH_FAILED') throw err
    throw new Error(`Unable to read stack ${id} deployment status from Portainer`)
  }

  const parsed = stackDeployStatusSchema.safeParse(raw)
  if (!parsed.success) {
    throw new Error(`Unexpected stack ${id} deployment status shape returned by Portainer`)
  }
  return { ...toDeploymentStatus(parsed.data), updateDate: parsed.data.UpdateDate ?? null }
}

export interface RedeployHooks {
  // Appelé après la lecture de l'état et avant l'envoi du PUT, avec l'UpdateDate de cette lecture (aucun appel
  // supplémentaire). Sert à valider en base l'intention d'envoyer (put_sent_at, update_date_before,
  // instantané) avant l'envoi : s'il échoue, le PUT ne part pas.
  beforePut?: (state: { updateDateBefore: number | null }) => Promise<void>
}

// Redéploiement sans perte d'état : relit Env et Option.Prune juste avant le PUT et les renvoie
// tels quels (docs/dev/security-rules.md, « toute écriture vers Portainer préserve l'état
// existant de la stack »). Si la lecture échoue, rien n'est envoyé - jamais de PUT à l'aveugle.
export async function redeployStack(stackId: number, environmentId: number, hooks: RedeployHooks = {}): Promise<RedeployOutcome> {
  const id = stackId.toString()
  const stackFileContent = await getStackFile(stackId)
  const state = await readStackStateForRedeploy(stackId)
  const updateDateBefore = state.UpdateDate ?? null
  await hooks.beforePut?.({ updateDateBefore })

  let response: Response
  try {
    response = await portainerRequest(
      `/api/stacks/${id}?endpointId=${environmentId.toString()}`,
      {
        method: 'PUT',
        signal: AbortSignal.timeout(REDEPLOY_PUT_TIMEOUT_MS),
        dispatcher: redeployPutDispatcher,
        body: JSON.stringify({
          stackFileContent,
          env: state.Env,
          prune: state.Option?.Prune ?? false,
          pullImage: true,
        }),
      }
    )
  } catch (err) {
    // 409 de Portainer seulement : un 409 sans corps Portainer vient d'un intermédiaire et ne dit rien du
    // déploiement (PortainerHttpError, fromPortainer false).
    if (err instanceof PortainerHttpError && err.status === 409 && err.fromPortainer) {
      throw new StackDeployConflictError()
    }
    throw err
  }

  // Corps lu ici et non par portainerFetch : c'est la stack complète, Env compris, qui ne passe que par
  // deploymentStatusSchema. Tout échec de lecture devient la même erreur, sans message ni cause d'origine.
  let body: unknown
  try {
    body = await readJsonBody(response)
  } catch (err) {
    // Nom seulement : un JSON invalide cite le corps (Env) dans son message d'origine.
    logger.warn({ stackId, errName: errorName(err) }, 'Portainer redeploy response body unreadable - redeploy mode not established')
    throw new RedeployResponseUnreadableError(stackId)
  }
  const parsed = deploymentStatusSchema.safeParse(body)
  return {
    updateDateBefore,
    response: parsed.success ? toDeploymentStatus(parsed.data) : null,
  }
}

// Confirms whether an image that failed to resolve against Docker Hub
// (401/404 on library/{image}) was ever actually pulled from a registry.
// Response type deliberately omits Config - RepoDigests is the only field
// ever read, so Config.Env cannot leak into logs or the return value by
// construction (no stripEnv() needed here, unlike stripEnv() usages
// elsewhere that operate on an object retained/logged in full).
export async function getImageInspection(
  environmentId: number,
  imageId: string,
  options: { signal?: AbortSignal } = {}
): Promise<{ repoDigests: string[] } | null> {
  try {
    const raw = await portainerFetch<{ RepoDigests?: string[] }>(
      `/api/endpoints/${environmentId.toString()}/docker/images/${encodeURIComponent(imageId)}/json`,
      options.signal === undefined ? undefined : { signal: options.signal }
    )
    return { repoDigests: raw.RepoDigests ?? [] }
  } catch (err) {
    const msg = errorMessage(err)
    if (msg === 'PORTAINER_AUTH_FAILED') throw err
    logger.warn({ environmentId, imageId, err: msg }, 'Failed to inspect image via Portainer')
    return null
  }
}

export async function getContainerDigests(environmentId: number): Promise<Map<string, string>> {
  const result = new Map<string, string>()

  try {
    const containers = await portainerFetch<PortainerContainerRaw[]>(
      `/api/endpoints/${environmentId.toString()}/docker/containers/json`
    )

    for (const container of containers) {
      const stripped = stripEnv(container)
      if (stripped.Image && stripped.ImageID) {
        result.set(stripped.Image, stripped.ImageID)
      }
    }
  } catch (err) {
    logger.warn({ environmentId, err: errorMessage(err) }, 'Failed to get container digests')
  }

  return result
}
