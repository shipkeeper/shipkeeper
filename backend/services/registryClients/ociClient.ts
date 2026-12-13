import { fetch as undiciFetch, type Dispatcher } from 'undici'
import { logger } from '../../logger'
import { describeError } from '../../lib/describeError'
import { resolveAndValidateHost, buildPinnedDispatcher, type ValidatedGenericHost } from './hostGuard'

// Generic OCI distribution client - scoped to exactly four named hosts (ghcr.io,
// gcr.io, quay.io, registry-1.docker.io), no auto-hosted/Harbor/Nexus support (product
// decision, not an oversight). Docker Hub follows the exact same probe-first/challenge
// flow as the other three - no token-first bypass (confirmed empirically: an anonymous
// probe never counts against Docker Hub's pull rate limit, see the internal notes).
// Optional Basic auth credentials on the token request leave only for Docker Hub: manifest host
// registry-1.docker.io, token service exactly https://auth.docker.io/token with
// service=registry.docker.io (isDockerHubTokenService) - the challenge is written by the registry,
// so its realm alone is never trusted with them.

export type OciRegistryHost = 'ghcr.io' | 'gcr.io' | 'quay.io' | 'registry-1.docker.io'

// Élargit registryHost aux hosts oci-generic déjà validés par la garde SSRF
// (hostGuard.ts) - ValidatedGenericHost ne peut être construit qu'après un
// HostValidation positif, jamais par un cast direct depuis ce module.
export type AnyRegistryHost = OciRegistryHost | ValidatedGenericHost

// 'access-denied' : le registre refuse ce dépôt sans identifiants valides pour lui - dépôt ou tag
// inexistant, ou image privée. Réponses relevées le 2026-11-08 par sondes anonymes (même protocole
// que getOciManifestDigest), pour un dépôt inexistant :
//   - registry-1.docker.io : sonde 401, jeton 200, manifeste 401 avec
//     WWW-Authenticate error="insufficient_scope", code UNAUTHORIZED (library/shipkeeper:test) ;
//   - quay.io : sonde 401, jeton 200, manifeste 401 UNAUTHORIZED ;
//   - ghcr.io : sonde 401, jeton 403 DENIED « requested access to the resource is denied » ;
//   - gcr.io : sonde 401, jeton 403 DENIED « Unauthenticated request ».
// Un tag inexistant d'un dépôt existant renvoie 404 MANIFEST_UNKNOWN sur les quatre ('not-found').
// Spec distribution (opencontainers/distribution-spec, spec.md, « Error Codes ») : DENIED « requested
// access to the resource is denied », UNAUTHORIZED « authentication required », NAME_UNKNOWN /
// MANIFEST_UNKNOWN pour un dépôt ou un manifeste inconnu ; un registre peut répondre 401/403 plutôt
// que 404 pour ne pas révéler l'existence d'un dépôt privé - d'où l'ambiguïté absent/privé.
// 'auth-failed' est réservé aux identifiants envoyés et rejetés par le point de jeton (Docker Hub :
// 401 « incorrect username or password ») : une erreur de configuration, pas une absence.
// 'redirect-refused' : une redirection (3xx) sur une demande de jeton ou de manifeste - jamais suivie
// (voir registryFetch), refus déterministe comme 'malformed-challenge'.
// 'dockerhub-relay' : pas un échec - l'hôte (générique) renvoie au service de jeton de Docker Hub pour
// ce même dépôt (detectDockerHubRelay) ; l'appelant résout l'image auprès de Docker Hub.
export type OciErrorKind = 'malformed-challenge' | 'not-found' | 'network-error' | 'auth-failed' | 'access-denied' | 'rate-limit' | 'ssrf-blocked' | 'redirect-refused' | 'dockerhub-relay'

// Docker Hub : seul hôte de manifeste, seul service de jeton et seul nom de service auxquels les
// identifiants DOCKERHUB_USERNAME/TOKEN, et le jeton obtenu avec eux, peuvent être envoyés.
const DOCKER_HUB_REGISTRY_HOST = 'registry-1.docker.io'
const DOCKER_HUB_TOKEN_HOST = 'auth.docker.io'
const DOCKER_HUB_TOKEN_SERVICE = 'registry.docker.io'

export interface OciTokenCredentials {
  username: string
  password: string
}

export interface OciTargetPlatform {
  architecture: string
  os: string
}

export interface OciDigestResult {
  digest: string | null
  // config.digest of the same platform-specific manifest - a REQUIRED field per the OCI
  // image-spec (manifest.md: "config" is REQUIRED; descriptor.md: "digest" is REQUIRED),
  // content-addressable so identical across registries by construction. Extracted from
  // the manifest body already received alongside Docker-Content-Digest - no extra network
  // call. Null only when no platform-specific manifest body was ever fetched/parsed (e.g.
  // the requested platform is absent from a multi-arch index) - never a registry quirk.
  configDigest: string | null
  // Mirrors the fetchFailed contract used by callers (true = genuine anomaly worth
  // surfacing/logging, false = expected outcome) - redefined locally rather than
  // imported, so this module stays fully independent of registry.ts.
  fetchFailed: boolean
  errorKind: OciErrorKind | null
  // Docker-Content-Digest of what the tag points to - the index of a multi-arch image, or its single
  // manifest - on a success only. Compared by HEAD at the next resolution (OciKnownDigests).
  tagDigest?: string | null
  // On a rate limit only: what the 429 said about when to come back (headers of that response).
  rateLimit?: OciRateLimitHints
}

// retryAfterMs: Retry-After (RFC 9110, delta-seconds or HTTP-date). windowMs: the w= window of
// ratelimit-limit ("100;w=3600", Docker Hub). null when absent or unreadable.
export interface OciRateLimitHints {
  retryAfterMs: number | null
  windowMs: number | null
}

function parseRetryAfter(value: string | null): number | null {
  if (value === null) return null
  const trimmed = value.trim()
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000
  const at = Date.parse(trimmed)
  return Number.isNaN(at) ? null : Math.max(0, at - Date.now())
}

function parseRateLimitWindow(value: string | null): number | null {
  const match = value?.match(/;\s*w=(\d+)/)
  return match ? Number(match[1]) * 1000 : null
}

function rateLimitHintsOf(response: Response): OciRateLimitHints {
  return {
    retryAfterMs: parseRetryAfter(response.headers.get('Retry-After')),
    windowMs: parseRateLimitWindow(response.headers.get('ratelimit-limit')),
  }
}

// The last full resolution of this tag, for this platform: its tag digest and the digests it gave.
// Content addressing chains them - same index (or manifest) digest, same platform manifest, same
// config - so a HEAD showing the same tag digest settles the comparison without any GET.
export interface OciKnownDigests {
  tagDigest: string
  digest: string | null
  configDigest: string | null
}

class OciClientError extends Error {
  constructor(public readonly kind: OciErrorKind, message: string, public readonly rateLimit?: OciRateLimitHints) {
    super(message)
    this.name = 'OciClientError'
  }
}

// Every 429 of this module, whichever request drew it - its headers travel with the error.
function rateLimitError(response: Response, message: string): OciClientError {
  return new OciClientError('rate-limit', message, rateLimitHintsOf(response))
}

const ACCEPT_HEADER = [
  'application/vnd.docker.distribution.manifest.v2+json',
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  // Sans ce media type, GHCR/GCR renvoient 404 sur le manifest d'une plateforme
  // individuelle d'un index construit en OCI natif (buildx) - confirmé par appel
  // réseau réel, voir les notes internes.
  'application/vnd.oci.image.manifest.v1+json',
].join(', ')

function buildManifestUrl(host: AnyRegistryHost, repository: string, reference: string): string {
  return `https://${host}/v2/${repository}/manifests/${reference}`
}

// Every request of this module, token and manifest alike, on every registry. A redirect is never
// followed: undici's default ('follow') keeps the Authorization header on a same-origin redirect
// and would carry the request, credentials or token, wherever the registry points to. 'manual'
// hands back the 3xx response itself (undici lib/web/fetch/index.js, "request.redirect ===
// 'manual'": "response = actualResponse"), refused here as a deterministic outcome - 'error' would
// surface as a generic network error, retried as if transient.
async function registryFetch(
  url: string,
  init: { method?: 'GET' | 'HEAD'; headers: Record<string, string>; dispatcher: Dispatcher | undefined }
): Promise<Response> {
  const response = await undiciFetch(url, { ...init, redirect: 'manual' })
  if (response.status >= 300 && response.status < 400) {
    throw new OciClientError('redirect-refused', `Redirect refused (${response.status.toString()}): ${url}`)
  }
  return response
}

// HEAD sends the very same Accept as GET: a registry may serve another representation (and digest)
// of the same tag for another Accept.
async function fetchManifest(
  url: string,
  token: string | null,
  dispatcher: Dispatcher | undefined,
  method: 'GET' | 'HEAD' = 'GET'
): Promise<Response> {
  const headers: Record<string, string> = { Accept: ACCEPT_HEADER }
  if (token) {
    headers.Authorization = `Bearer ${token}`
  }
  return registryFetch(url, { method, headers, dispatcher })
}

// A tag manifest request made with a token (or after an anonymous 200): no response here is a
// challenge anymore. A 429 on a HEAD carries no body - none is read.
function assertManifestReadable(response: Response): void {
  if (response.status === 404) {
    throw new OciClientError('not-found', 'Manifest request returned 404')
  }
  if (response.status === 401 || response.status === 403) {
    // The token was issued but does not grant pull on this repository (Docker Hub:
    // error="insufficient_scope"): absent, or private and not readable with these credentials.
    throw new OciClientError('access-denied', 'Manifest request still unauthorized after obtaining a token')
  }
  if (response.status === 429) {
    throw rateLimitError(response, 'Authenticated manifest request rate-limited')
  }
  if (!response.ok) {
    throw new OciClientError('network-error', `Manifest retry request failed: ${response.status.toString()}`)
  }
}

interface BearerChallenge {
  realm: string
  service: string | null
  scope: string | null
}

// Parses `Bearer realm="...",service="...",scope="..."` - service and scope are
// optional per the OCI distribution spec (see GCR/Quay fixtures in ociClient.test.ts,
// neither includes scope). A 401 with no header, or one without a `realm`, is treated
// as a malformed challenge - never guessed or reconstructed.
function parseWwwAuthenticateHeader(headerValue: string | null): BearerChallenge | null {
  if (!headerValue || !/^Bearer\s/i.test(headerValue)) {
    return null
  }

  const params: Record<string, string> = {}
  const paramPattern = /(\w+)="([^"]*)"/g
  let match: RegExpExecArray | null
  while ((match = paramPattern.exec(headerValue)) !== null) {
    params[match[1]] = match[2]
  }

  if (!params.realm) {
    return null
  }

  return { realm: params.realm, service: params.service ?? null, scope: params.scope ?? null }
}

// The scope is always computed here from the repository being resolved, never taken from the
// challenge: the registry writing the challenge could otherwise ask a token for another repository
// (a private one of the account) or another action than pull.
function buildTokenUrl(challenge: BearerChallenge, repository: string): string {
  const url = new URL(challenge.realm)
  if (challenge.service) {
    url.searchParams.set('service', challenge.service)
  }
  url.searchParams.set('scope', `repository:${repository}:pull`)
  return url.toString()
}

// Exactly https://auth.docker.io/token with service=registry.docker.io - compared on the parsed URL,
// never by substring: no other host or suffix, no http, no explicit port, no userinfo, no query.
function isDockerHubTokenService(challenge: BearerChallenge): boolean {
  let realm: URL
  try {
    realm = new URL(challenge.realm)
  } catch {
    return false
  }
  return realm.protocol === 'https:'
    && realm.hostname === DOCKER_HUB_TOKEN_HOST
    && realm.port === ''
    && realm.username === ''
    && realm.password === ''
    && realm.pathname === '/token'
    && realm.search === ''
    && realm.hash === ''
    && challenge.service === DOCKER_HUB_TOKEN_SERVICE
}

interface OciTokenResponseBody {
  token?: string
  access_token?: string
}

// Renamed from fetchAnonymousToken: the request is no longer necessarily anonymous once
// tokenCredentials is honored - the old name silently misdescribed the function the
// moment it gained the ability to carry credentials.
async function fetchToken(
  tokenUrl: string,
  credentials: OciTokenCredentials | undefined,
  dispatcher: Dispatcher | undefined
): Promise<string> {
  const headers: Record<string, string> = {}
  if (credentials) {
    const encoded = Buffer.from(`${credentials.username}:${credentials.password}`).toString('base64')
    headers.Authorization = `Basic ${encoded}`
  }

  const response = await registryFetch(tokenUrl, { headers, dispatcher })

  if (response.status === 401 || response.status === 403) {
    // Explicit denial by the token endpoint itself - a deterministic refusal, not a transient
    // fetch failure. Bucketing this under network-error would let a caller (staleRecheck.ts)
    // retry it as if it were transient, repeating the exact budget-burning mistake already fixed
    // once there for a different structurally-unresolvable case. With credentials sent, they
    // were rejected (configuration error); anonymously, the repository is absent or private
    // (GHCR/GCR answer 403 DENIED here for a repository that does not exist).
    throw new OciClientError(
      credentials ? 'auth-failed' : 'access-denied',
      `Token endpoint explicitly denied the request: ${response.status.toString()}`
    )
  }

  if (response.status === 429) {
    throw rateLimitError(response, 'Token endpoint rate-limited the request')
  }

  if (!response.ok) {
    throw new OciClientError('network-error', `Token request failed: ${response.status.toString()}`)
  }

  const body = (await response.json()) as OciTokenResponseBody
  const token = body.token ?? body.access_token
  if (!token) {
    // The endpoint answered (2xx) but in an unusable shape - same family as a malformed
    // challenge (a response exists, it just can't be used), not a network problem.
    throw new OciClientError('malformed-challenge', 'Token response missing both token and access_token fields')
  }

  return token
}

interface OciManifestListEntry {
  digest: string
  platform?: { architecture?: string; os?: string }
}

interface OciManifestList {
  manifests?: OciManifestListEntry[]
}

interface OciManifestBody {
  config?: { digest?: string }
}

interface ExtractedDigests {
  digest: string | null
  configDigest: string | null
}

// config.digest is REQUIRED by the OCI image-spec on every valid manifest (see
// OciDigestResult's comment) - a parse failure here means a malformed/unexpected body,
// not an absent field. Never let that take down the header-based digest (already
// resolved and correct) - log and degrade to configDigest: null instead.
async function readConfigDigest(
  response: Response,
  context: { registryHost: AnyRegistryHost; repository: string }
): Promise<string | null> {
  try {
    const body = (await response.json()) as OciManifestBody
    return body.config?.digest ?? null
  } catch (err) {
    logger.warn(
      { ...context, err: (err as Error).message },
      'Failed to parse manifest body for config.digest - remote_config_digest will stay null'
    )
    return null
  }
}

async function extractManifestDigest(
  response: Response,
  registryHost: AnyRegistryHost,
  repository: string,
  token: string | null,
  registryDispatcher: Dispatcher | undefined,
  platform?: OciTargetPlatform
): Promise<ExtractedDigests> {
  const contentType = response.headers.get('Content-Type') ?? ''

  if (!contentType.includes('manifest.list') && !contentType.includes('image.index')) {
    const digest = response.headers.get('Docker-Content-Digest')
    const configDigest = await readConfigDigest(response, { registryHost, repository })
    return { digest, configDigest }
  }

  const list = (await response.json()) as OciManifestList
  const targetArchitecture = platform?.architecture ?? 'amd64'
  const targetOs = platform?.os ?? 'linux'
  const entry = list.manifests?.find(
    m => m.platform?.architecture === targetArchitecture && m.platform.os === targetOs
  )

  if (!entry) {
    // No platform-specific manifest fetched - nothing to extract config.digest from.
    return { digest: response.headers.get('Docker-Content-Digest'), configDigest: null }
  }

  const platformUrl = buildManifestUrl(registryHost, repository, entry.digest)
  const platformResponse = await fetchManifest(platformUrl, token, registryDispatcher)

  if (platformResponse.status === 404) {
    // Digest annoncé par l'index mais introuvable à cette URL (jamais observé en
    // pratique, mais déterministe comme les 404 tag déjà traités plus haut) - un
    // retry ne changera jamais ce résultat, donc pas de network-error ici.
    throw new OciClientError(
      'not-found',
      `Platform-specific manifest request returned 404: ${platformUrl}`
    )
  }

  if (platformResponse.status === 429) {
    throw rateLimitError(platformResponse, `Platform-specific manifest request rate-limited: ${platformUrl}`)
  }

  if (!platformResponse.ok) {
    throw new OciClientError(
      'network-error',
      `Platform-specific manifest request failed: ${platformResponse.status.toString()}`
    )
  }

  const digest = platformResponse.headers.get('Docker-Content-Digest')
  const configDigest = await readConfigDigest(platformResponse, { registryHost, repository })
  return { digest, configDigest }
}

export async function getOciManifestDigest(params: {
  registryHost: AnyRegistryHost
  repository: string
  tag: string
  platform?: OciTargetPlatform
  tokenCredentials?: OciTokenCredentials
  registryDispatcher: Dispatcher | undefined
  // HEAD first: with a known tag digest, the tag is asked by HEAD (never counted as a pull by Docker
  // Hub, see docs.docker.com/docker-hub/usage/pulls/ and the 2026-11-08 measure in the internal specification);
  // a full GET only when the tag digest changed or the registry sent none.
  known?: OciKnownDigests
  // Generic hosts only: a challenge pointing to Docker Hub's token service for this very repository
  // (docker.n8n.io, a Scarf gateway in front of Docker Hub) stops here - no token is asked, and the
  // host never receives one.
  detectDockerHubRelay?: boolean
}): Promise<OciDigestResult> {
  const { registryHost, repository, tag, platform, tokenCredentials, registryDispatcher, known, detectDockerHubRelay = false } = params
  const manifestUrl = buildManifestUrl(registryHost, repository, tag)
  const method = known ? 'HEAD' : 'GET'

  // The tag response (HEAD or GET) is readable: unchanged since `known` → known digests; otherwise
  // the full GET (if not done yet) and the extraction, index → platform manifest.
  async function resolveTagResponse(response: Response, token: string | null): Promise<OciDigestResult> {
    let tagResponse = response
    if (method === 'HEAD') {
      const headDigest = response.headers.get('Docker-Content-Digest')
      if (known && headDigest !== null && headDigest === known.tagDigest) {
        return { digest: known.digest, configDigest: known.configDigest, tagDigest: headDigest, fetchFailed: false, errorKind: null }
      }
      tagResponse = await fetchManifest(manifestUrl, token, registryDispatcher)
      assertManifestReadable(tagResponse)
    }
    const { digest, configDigest } = await extractManifestDigest(tagResponse, registryHost, repository, token, registryDispatcher, platform)
    return { digest, configDigest, tagDigest: tagResponse.headers.get('Docker-Content-Digest'), fetchFailed: false, errorKind: null }
  }

  try {
    const probeResponse = await fetchManifest(manifestUrl, null, registryDispatcher, method)

    if (probeResponse.status === 404) {
      return { digest: null, configDigest: null, fetchFailed: false, errorKind: 'not-found' }
    }

    if (probeResponse.ok) {
      return await resolveTagResponse(probeResponse, null)
    }

    if (probeResponse.status === 429) {
      throw rateLimitError(probeResponse, 'Anonymous manifest probe rate-limited')
    }

    if (probeResponse.status !== 401) {
      throw new OciClientError('network-error', `Unexpected manifest probe status: ${probeResponse.status.toString()}`)
    }

    const challenge = parseWwwAuthenticateHeader(probeResponse.headers.get('WWW-Authenticate'))
    if (!challenge) {
      throw new OciClientError('malformed-challenge', 'Missing or unparseable WWW-Authenticate header on 401')
    }

    // Same repository name on both sides, or not a relay: a challenge scope naming another repository
    // (a relay mapping names its own way) leaves the generic flow in charge.
    if (
      detectDockerHubRelay
      && isDockerHubTokenService(challenge)
      && (challenge.scope === null || challenge.scope === `repository:${repository}:pull`)
    ) {
      return { digest: null, configDigest: null, fetchFailed: false, errorKind: 'dockerhub-relay' }
    }

    const realmHostname = new URL(challenge.realm).hostname
    const realmValidation = await resolveAndValidateHost(realmHostname)

    if ('rejected' in realmValidation) {
      if (realmValidation.kind === 'blocked-range') {
        // Pas de log ici - le kind (confiance vs oci-generic) n'est pas connu à ce niveau.
        // Le log conditionnel appartient à applyOciDigestResult (registry.ts), qui a ce
        // contexte.
        return { digest: null, configDigest: null, fetchFailed: true, errorKind: 'ssrf-blocked' }
      }
      // dns-failure : réutilise le chemin network-error existant, comportement identique
      // à toute panne réseau transitoire.
      throw new OciClientError('network-error', `Token realm host resolution failed: ${realmValidation.reason}`)
    }

    const tokenDispatcher = buildPinnedDispatcher(realmValidation.ip)

    // Credentials only toward Docker Hub's own token service, and only when the token will be sent
    // to Docker Hub's own manifest host - otherwise the request goes on anonymously.
    const credentials = tokenCredentials && registryHost === DOCKER_HUB_REGISTRY_HOST && isDockerHubTokenService(challenge)
      ? tokenCredentials
      : undefined
    if (tokenCredentials && !credentials && registryHost === DOCKER_HUB_REGISTRY_HOST) {
      logger.warn({ registryHost, repository, realmHost: realmHostname }, 'Token service is not Docker Hub\'s - credentials withheld, anonymous token requested')
    }

    const token = await fetchToken(buildTokenUrl(challenge, repository), credentials, tokenDispatcher)
    const retryResponse = await fetchManifest(manifestUrl, token, registryDispatcher, method)
    assertManifestReadable(retryResponse)
    return await resolveTagResponse(retryResponse, token)
  } catch (err) {
    if (err instanceof OciClientError) {
      if (err.kind === 'not-found') {
        // Même contrat que les 404 sur tag déjà traités plus haut : outcome légitime,
        // pas une anomalie - fetchFailed: false, aucun warn.
        return { digest: null, configDigest: null, fetchFailed: false, errorKind: 'not-found' }
      }

      if (err.kind === 'access-denied') {
        // Réponse du registre, pas une panne (dépôt absent ou privé) : même contrat que not-found.
        logger.info({ registryHost, repository, tag, err: err.message }, 'OCI repository absent or private')
        return { digest: null, configDigest: null, fetchFailed: false, errorKind: 'access-denied' }
      }

      if (err.kind === 'rate-limit') {
        // Expected, temporary condition, not an anomaly - INFO, not WARN. Caller decides
        // whether/how to persist a cooldown; this module has no domain concept of one.
        logger.info(
          { registryHost, repository, tag, kind: err.kind, err: err.message },
          'OCI manifest resolution rate-limited'
        )
        return { digest: null, configDigest: null, fetchFailed: true, errorKind: 'rate-limit', rateLimit: err.rateLimit }
      }

      logger.warn(
        { registryHost, repository, tag, kind: err.kind, err: err.message },
        'OCI manifest resolution failed'
      )
      return { digest: null, configDigest: null, fetchFailed: true, errorKind: err.kind }
    }

    logger.error(
      { registryHost, repository, tag, err: (err as Error).message, cause: describeError(err) },
      'OCI manifest resolution - unexpected network error'
    )
    return { digest: null, configDigest: null, fetchFailed: true, errorKind: 'network-error' }
  }
}
