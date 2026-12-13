import { describe, it, expect, vi, beforeEach } from 'vitest'
import { Writable } from 'node:stream'

// Suivi d'un hissage (conception B, étape 2) : réponse du PUT, readStackDeployStatus, UpdateDate relevé
// avant le PUT, Id de conteneur, 409. Les journaux sont ceux d'un vrai Pino (niveau trace, sortie
// capturée) : un canari qui passerait par un champ, un message ou une sérialisation d'erreur y apparaîtrait.

vi.mock('../../config/env', () => ({
  env: { PORTAINER_URL: 'http://portainer.test' },
}))

const { pinoLines } = vi.hoisted(() => ({ pinoLines: [] as string[] }))
vi.mock('../../logger', async () => {
  const pino = (await import('pino')).default
  const sink = new Writable({
    write(chunk: Buffer, _enc: BufferEncoding, cb: () => void) {
      pinoLines.push(chunk.toString())
      cb()
    },
  })
  return { logger: pino({ level: 'trace' }, sink) }
})

process.env['PORTAINER_API_KEY'] = 'test-secret-key-12345'

// Le PUT part par le fetch du paquet undici, les autres appels par le fetch global : même mock pour les deux.
const { mockFetch } = vi.hoisted(() => ({ mockFetch: vi.fn() }))
vi.mock('undici', async importOriginal => ({
  ...await importOriginal<typeof import('undici')>(),
  fetch: (...args: unknown[]) => mockFetch(...args) as unknown,
}))
vi.stubGlobal('fetch', mockFetch)

const CANARY_ENV = 'canari-env-7f3a9c'
const CANARY_MESSAGE = 'canari-message-b41c2e'
const STACK_FILE = 'services:\n  app:\n    image: nginx:1.27\n'
const T0 = 1763100001
const UPDATE_DATE_BEFORE = 1763000000

// Comme une vraie réponse de Portainer : Content-Type application/json (pkg/libhttp/error, writeErrorResponse).
function jsonResponse(data: unknown, status = 200) {
  return Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ 'content-type': 'application/json' }),
    json: () => Promise.resolve(data),
    text: () => Promise.resolve(JSON.stringify(data)),
  } as Response)
}

// Corps qui n'est pas du JSON : le SyntaxError de response.json() cite le début du corps.
function unparsableResponse(body: string, status = 200) {
  return Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(JSON.parse(body) as unknown),
    text: () => Promise.resolve(body),
  } as Response)
}

// La stack telle que Portainer la renvoie (GET /api/stacks/{id}, et corps du PUT) : Env compris.
function portainerStack(overrides: Record<string, unknown> = {}) {
  return {
    Id: 10,
    Name: 'myapp',
    EndpointId: 1,
    Status: 1,
    UpdateDate: UPDATE_DATE_BEFORE,
    Env: [{ name: 'DB_PASSWORD', value: CANARY_ENV }],
    Option: { Prune: false },
    GitConfig: null,
    AutoUpdate: null,
    ...overrides,
  }
}

// Fichier puis état relu avant le PUT ; le troisième appel est le PUT.
function mockHoist(putResponse: () => Promise<Response>, stateOverrides: Record<string, unknown> = {}) {
  mockFetch
    .mockImplementationOnce(() => jsonResponse({ StackFileContent: STACK_FILE }))
    .mockImplementationOnce(() => jsonResponse(portainerStack(stateOverrides)))
    .mockImplementationOnce(putResponse)
}

function everythingLogged(): string {
  return pinoLines.join('')
}

async function caught(promise: Promise<unknown>): Promise<Error> {
  const err = await promise.then(() => null, (e: unknown) => e as Error)
  if (err === null) throw new Error('expected a rejection')
  return err
}

async function errorText(err: Error): Promise<string> {
  const { describeError } = await import('../../lib/describeError')
  return JSON.stringify([err.message, err.stack, describeError(err), { ...err }])
}

describe('suivi d\'un hissage : réponse du PUT, statut de déploiement, sans Env', () => {
  beforeEach(() => {
    mockFetch.mockReset()
    pinoLines.length = 0
  })

  describe('redeployStack : réponse du PUT', () => {
    it('asynchrone (≥ 2.41) : Status 3 et DeploymentStatus[].{Status,Time} lus, UpdateDate d\'avant le PUT retourné', async () => {
      mockHoist(() => jsonResponse(portainerStack({ Status: 3, DeploymentStatus: [{ Status: 3, Time: T0, Message: '' }] })))

      const { redeployStack } = await import('../../services/portainer')
      const outcome = await redeployStack(10, 1)

      expect(outcome).toEqual({
        updateDateBefore: UPDATE_DATE_BEFORE,
        response: { status: 3, deploymentStatus: [{ status: 3, time: T0 }] },
      })
    })

    it('synchrone (≤ 2.40) : Status lu, pas de DeploymentStatus → liste vide', async () => {
      mockHoist(() => jsonResponse(portainerStack({ Status: 1 })))

      const { redeployStack } = await import('../../services/portainer')
      const outcome = await redeployStack(10, 1)

      expect(outcome.response).toEqual({ status: 1, deploymentStatus: [] })
    })

    it('forme inattendue (Status non numérique) : response null, le hissage n\'échoue pas (comportement inchangé)', async () => {
      mockHoist(() => jsonResponse(portainerStack({ Status: '3' })))

      const { redeployStack } = await import('../../services/portainer')
      const outcome = await redeployStack(10, 1)

      expect(outcome).toEqual({ updateDateBefore: UPDATE_DATE_BEFORE, response: null })
    })

    it('Env et DeploymentStatus[].Message « canaris » dans la réponse du PUT : ni dans les journaux, ni dans la valeur retournée', async () => {
      mockHoist(() => jsonResponse(portainerStack({
        Status: 4,
        DeploymentStatus: [{ Status: 3, Time: T0, Message: '' }, { Status: 4, Time: T0 + 5, Message: `compose up failed: ${CANARY_MESSAGE}` }],
      })))

      const { redeployStack } = await import('../../services/portainer')
      const outcome = await redeployStack(10, 1)

      expect(JSON.stringify(outcome)).not.toContain(CANARY_ENV)
      expect(JSON.stringify(outcome)).not.toContain(CANARY_MESSAGE)
      expect(Object.keys(outcome.response?.deploymentStatus[1] ?? {})).toEqual(['status', 'time'])
      expect(everythingLogged()).not.toContain(CANARY_ENV)
      expect(everythingLogged()).not.toContain(CANARY_MESSAGE)
    })

    it('réponse 200 illisible (le SyntaxError cite le début du corps) : erreur reconstruite sans le corps, rien dans les journaux', async () => {
      const LEAKY = `${CANARY_ENV} is not json`
      mockHoist(() => unparsableResponse(LEAKY))

      const { redeployStack } = await import('../../services/portainer')
      const err = await caught(redeployStack(10, 1))

      expect(err.message).toMatch(/redeploy of stack 10/)
      expect(await errorText(err)).not.toContain('canari')
      expect(everythingLogged()).not.toContain('canari')
    })

    // Corps d'une réponse d'erreur (§3.7, D4) : jamais journalisé ni attaché à l'erreur, quelle que soit sa forme. La
    // sortie de compose citée par details peut contenir une valeur interpolée hors Env (fichier .env de la stack,
    // valeur écrite en dur), que le caviardage des valeurs d'Env connues ne retire pas.
    const CANARY_COMPOSE = 'canari-compose-5d81e0'
    it.each([
      ['500 de Portainer, details cite une valeur hors Env', () => jsonResponse({ message: 'Failed to deploy a stack', details: `compose up: bad value ${CANARY_COMPOSE}` }, 500)],
      ['502 d\'un intermédiaire, page HTML', () => unparsableResponse(`<html><body>Bad gateway ${CANARY_COMPOSE}</body></html>`, 502)],
      ['500 au JSON imbriqué (Env au second niveau)', () => jsonResponse({ stack: { Env: [{ name: 'X', value: CANARY_COMPOSE }] } }, 500)],
    ])('PUT en échec (%s) : corps ni journalisé ni attaché à l\'erreur', async (_label, response) => {
      mockHoist(response)

      const { redeployStack } = await import('../../services/portainer')
      const err = await caught(redeployStack(10, 1))

      expect(err).toHaveProperty('status')
      expect(err).not.toHaveProperty('portainerResponse')
      expect(await errorText(err)).not.toContain(CANARY_COMPOSE)
      expect(everythingLogged()).not.toContain(CANARY_COMPOSE)
    })

    // Lecture impossible du corps (coupure pendant la lecture) : l'effet reste sûr (origine non établie, issue
    // inconnue), mais la cause est journalisée, par son nom seulement (le message d'un SyntaxError cite le corps).
    it('500 au corps illisible (coupure pendant la lecture) : origine non établie, cause journalisée sans le corps', async () => {
      mockHoist(() => Promise.resolve({
        ok: false,
        status: 500,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: () => Promise.reject(new TypeError('terminated')),
      } as unknown as Response))

      const { redeployStack } = await import('../../services/portainer')
      const err = await caught(redeployStack(10, 1))

      expect(err).toMatchObject({ status: 500, fromPortainer: false })
      expect(everythingLogged()).toContain('Portainer error response body unreadable')
      expect(everythingLogged()).toContain('"errName":"TypeError"')
    })

    it('200 au corps illisible : RedeployResponseUnreadableError, cause journalisée par son nom, jamais le corps', async () => {
      mockHoist(() => unparsableResponse(`${CANARY_ENV} not json`))

      const { redeployStack } = await import('../../services/portainer')
      await caught(redeployStack(10, 1))

      expect(everythingLogged()).toContain('Portainer redeploy response body unreadable')
      expect(everythingLogged()).toContain('"errName":"Error"')
      expect(everythingLogged()).not.toContain('canari')
    })

    it('409 (≥ 2.41, déploiement déjà en cours) : type d\'erreur dédié, message inchangé, corps jamais attaché', async () => {
      mockHoist(() => jsonResponse({ message: 'Unable to update stack', details: `already deploying (${CANARY_ENV})` }, 409))

      const { redeployStack } = await import('../../services/portainer')
      const { StackDeployConflictError } = await import('../../lib/stackDeployConflictError')
      const err = await caught(redeployStack(10, 1))

      expect(err).toBeInstanceOf(StackDeployConflictError)
      expect(err.message).toBe('PORTAINER_HTTP_ERROR_409')
      expect(err).not.toHaveProperty('portainerResponse')
      expect(await errorText(err)).not.toContain(CANARY_ENV)
      expect(everythingLogged()).not.toContain(CANARY_ENV)
    })

    it('les autres erreurs HTTP du PUT gardent leur forme (500 → Error PORTAINER_HTTP_ERROR_500, pas le type du 409)', async () => {
      mockHoist(() => jsonResponse({ message: 'Failed to deploy' }, 500))

      const { redeployStack } = await import('../../services/portainer')
      const { StackDeployConflictError } = await import('../../lib/stackDeployConflictError')
      const err = await caught(redeployStack(10, 1))

      expect(err.message).toBe('PORTAINER_HTTP_ERROR_500')
      expect(err).not.toBeInstanceOf(StackDeployConflictError)
    })

    // Origine de l'erreur du PUT (fromPortainer, §3.3) : établie sur le corps brut et l'en-tête Content-Type.
    function rawResponse(body: string, status: number, contentType: string | null) {
      return Promise.resolve({
        ok: false,
        status,
        headers: new Headers(contentType === null ? {} : { 'content-type': contentType }),
        json: () => Promise.resolve(JSON.parse(body) as unknown),
        text: () => Promise.resolve(body),
      } as Response)
    }

    it.each<[string, () => Promise<Response>, number, boolean]>([
      ['500 au format Portainer', () => jsonResponse({ message: 'Unable to deploy stack', details: 'Failed to pull images' }, 500), 500, true],
      ['502 au format Portainer', () => jsonResponse({ message: 'Unable to deploy stack', details: 'x' }, 502), 502, true],
      ['500 en page HTML (proxy)', () => rawResponse('<html><body>Internal Server Error</body></html>', 500, 'text/html'), 500, false],
      ['502 en texte brut (Traefik)', () => rawResponse('Bad Gateway', 502, 'text/plain; charset=utf-8'), 502, false],
      ['522 de Cloudflare', () => rawResponse('<!DOCTYPE html><title>522: Connection timed out</title>', 522, 'text/html; charset=UTF-8'), 522, false],
      ['504 à corps vide', () => rawResponse('', 504, null), 504, false],
      ['500 en JSON d\'une autre forme', () => jsonResponse({ error: 'upstream' }, 500), 500, false],
    ])('PUT en %s : PortainerHttpError, status et fromPortainer', async (_label, putResponse, status, fromPortainer) => {
      mockHoist(putResponse)

      const { redeployStack } = await import('../../services/portainer')
      const { PortainerHttpError } = await import('../../lib/portainerHttpError')
      const err = await caught(redeployStack(10, 1))

      expect(err).toBeInstanceOf(PortainerHttpError)
      expect(err).toMatchObject({ message: `PORTAINER_HTTP_ERROR_${status.toString()}`, status, fromPortainer })
    })

    it('409 sans corps Portainer (intermédiaire) : pas le type du conflit, PortainerHttpError 409 fromPortainer false', async () => {
      mockHoist(() => rawResponse('<html>409 Conflict</html>', 409, 'text/html'))

      const { redeployStack } = await import('../../services/portainer')
      const { StackDeployConflictError } = await import('../../lib/stackDeployConflictError')
      const err = await caught(redeployStack(10, 1))

      expect(err).not.toBeInstanceOf(StackDeployConflictError)
      expect(err).toMatchObject({ message: 'PORTAINER_HTTP_ERROR_409', status: 409, fromPortainer: false })
    })

    it.each<[string, () => Promise<Response>, boolean]>([
      ['au format Portainer', () => jsonResponse({ message: 'Unauthorized', details: 'Unauthorized' }, 401), true],
      ['d\'un intermédiaire (page de connexion)', () => rawResponse('<html>Login required</html>', 401, 'text/html'), false],
    ])('PUT en 401 %s : PORTAINER_AUTH_FAILED, fromPortainer établi, corps jamais journalisé', async (_label, putResponse, fromPortainer) => {
      mockHoist(putResponse)

      const { redeployStack } = await import('../../services/portainer')
      const err = await caught(redeployStack(10, 1))

      expect(err).toMatchObject({ message: 'PORTAINER_AUTH_FAILED', status: 401, fromPortainer })
      expect(everythingLogged()).not.toContain('Login required')
    })

    it('réponse 200 illisible : RedeployResponseUnreadableError (PUT accepté, mode non établi)', async () => {
      mockHoist(() => unparsableResponse('not json'))

      const { redeployStack } = await import('../../services/portainer')
      const { RedeployResponseUnreadableError } = await import('../../lib/portainerHttpError')

      expect(await caught(redeployStack(10, 1))).toBeInstanceOf(RedeployResponseUnreadableError)
    })

    it.each([
      { label: 'absent', overrides: { UpdateDate: undefined } },
      { label: 'non numérique', overrides: { UpdateDate: '2026-11-14' } },
    ])('UpdateDate $label à la lecture d\'avant le PUT : updateDateBefore null, le PUT part quand même', async ({ overrides }) => {
      mockHoist(() => jsonResponse(portainerStack({ Status: 1 })), overrides)

      const { redeployStack } = await import('../../services/portainer')
      const outcome = await redeployStack(10, 1)

      expect(outcome.updateDateBefore).toBeNull()
      expect((mockFetch.mock.calls as [string, RequestInit | undefined][]).filter(([, init]) => init?.method === 'PUT')).toHaveLength(1)
    })

    it('charge utile du PUT inchangée à l\'octet près (URL, méthode, en-têtes, corps)', async () => {
      mockHoist(() => jsonResponse(portainerStack({ Status: 1 })), { Option: { Prune: true } })

      const { redeployStack } = await import('../../services/portainer')
      await redeployStack(10, 1)

      const [url, init] = (mockFetch.mock.calls as [string, RequestInit][])[2]
      expect(url).toBe('http://portainer.test/api/stacks/10?endpointId=1')
      expect(init.method).toBe('PUT')
      expect(init.headers).toEqual({ 'Content-Type': 'application/json', 'X-API-Key': 'test-secret-key-12345' })
      expect(init.body).toBe(
        '{"stackFileContent":"services:\\n  app:\\n    image: nginx:1.27\\n",' +
        `"env":[{"name":"DB_PASSWORD","value":"${CANARY_ENV}"}],"prune":true,"pullImage":true}`
      )
    })

    // Crochet beforePut : l'intention d'envoyer est validée en base avant le PUT (conception B, §3.5).
    it('beforePut : appelé après la lecture de l\'état, avant le PUT, avec l\'UpdateDate de cette lecture, sans appel supplémentaire', async () => {
      mockHoist(() => jsonResponse(portainerStack({ Status: 1 })))
      const fetchCallsAtHook: number[] = []
      const beforePut = vi.fn(() => {
        fetchCallsAtHook.push(mockFetch.mock.calls.length)
        return Promise.resolve()
      })

      const { redeployStack } = await import('../../services/portainer')
      await redeployStack(10, 1, { beforePut })

      expect(beforePut).toHaveBeenCalledExactlyOnceWith({ updateDateBefore: UPDATE_DATE_BEFORE })
      // Fichier et état déjà lus, PUT pas encore parti.
      expect(fetchCallsAtHook).toEqual([2])
      expect(mockFetch).toHaveBeenCalledTimes(3)
    })

    it('beforePut : UpdateDate absent de l\'état relu → null transmis', async () => {
      mockHoist(() => jsonResponse(portainerStack({ Status: 1 })), { UpdateDate: undefined })
      const beforePut = vi.fn(() => Promise.resolve())

      const { redeployStack } = await import('../../services/portainer')
      await redeployStack(10, 1, { beforePut })

      expect(beforePut).toHaveBeenCalledWith({ updateDateBefore: null })
    })

    it('beforePut en échec (base indisponible) : erreur propagée, aucun PUT envoyé', async () => {
      mockHoist(() => jsonResponse(portainerStack({ Status: 1 })))

      const { redeployStack } = await import('../../services/portainer')
      const err = await caught(redeployStack(10, 1, { beforePut: () => Promise.reject(new Error('SQLITE_IOERR')) }))

      expect(err.message).toBe('SQLITE_IOERR')
      expect((mockFetch.mock.calls as [string, RequestInit | undefined][]).filter(([, init]) => init?.method === 'PUT')).toHaveLength(0)
    })

    it('lecture de l\'état en échec : beforePut jamais appelé (rien n\'est validé pour un PUT qui ne partira pas)', async () => {
      mockFetch
        .mockImplementationOnce(() => jsonResponse({ StackFileContent: STACK_FILE }))
        .mockImplementationOnce(() => jsonResponse({ message: 'boom' }, 500))
      const beforePut = vi.fn(() => Promise.resolve())

      const { redeployStack } = await import('../../services/portainer')
      await caught(redeployStack(10, 1, { beforePut }))

      expect(beforePut).not.toHaveBeenCalled()
    })
  })

  describe('readStackDeployStatus : GET /api/stacks/{id} de suivi', () => {
    it('lit Status, DeploymentStatus[].{Status,Time} et UpdateDate, en un seul GET', async () => {
      mockFetch.mockImplementationOnce(() => jsonResponse(portainerStack({
        Status: 1, UpdateDate: UPDATE_DATE_BEFORE + 60, DeploymentStatus: [{ Status: 3, Time: T0, Message: '' }, { Status: 1, Time: T0 + 40, Message: '' }],
      })))

      const { readStackDeployStatus } = await import('../../services/portainer')
      const status = await readStackDeployStatus(10)

      expect(status).toEqual({
        status: 1,
        deploymentStatus: [{ status: 3, time: T0 }, { status: 1, time: T0 + 40 }],
        updateDate: UPDATE_DATE_BEFORE + 60,
      })
      expect(mockFetch.mock.calls.map(([url]) => url as string)).toEqual(['http://portainer.test/api/stacks/10'])
    })

    it('champs absents (≤ 2.40 : ni DeploymentStatus) → null / liste vide, sans erreur', async () => {
      mockFetch.mockImplementationOnce(() => jsonResponse({ Id: 10, Env: [{ name: 'DB_PASSWORD', value: CANARY_ENV }] }))

      const { readStackDeployStatus } = await import('../../services/portainer')
      expect(await readStackDeployStatus(10)).toEqual({ status: null, deploymentStatus: [], updateDate: null })
    })

    it('Env et DeploymentStatus[].Message « canaris » : ni dans les journaux, ni dans la valeur retournée, dont le type ne porte pas Env', async () => {
      mockFetch.mockImplementationOnce(() => jsonResponse(portainerStack({
        Status: 4, DeploymentStatus: [{ Status: 4, Time: T0, Message: `pull failed: ${CANARY_MESSAGE}` }],
      })))

      const { readStackDeployStatus } = await import('../../services/portainer')
      const status = await readStackDeployStatus(10)

      expect(Object.keys(status).sort()).toEqual(['deploymentStatus', 'status', 'updateDate'])
      expect(JSON.stringify(status)).not.toContain(CANARY_ENV)
      expect(JSON.stringify(status)).not.toContain(CANARY_MESSAGE)
      expect(everythingLogged()).not.toContain(CANARY_ENV)
      expect(everythingLogged()).not.toContain(CANARY_MESSAGE)
    })

    it.each([
      { label: 'JSON invalide citant le canari', respond: () => unparsableResponse(`${CANARY_ENV} oops`) },
      { label: 'forme inattendue (Status non numérique) avec Env canari', respond: () => jsonResponse(portainerStack({ Status: 'deploying' })) },
      { label: 'DeploymentStatus sans Time, Message canari', respond: () => jsonResponse(portainerStack({ DeploymentStatus: [{ Status: 4, Message: CANARY_MESSAGE }] })) },
      { label: 'erreur réseau', respond: () => Promise.reject(new TypeError('fetch failed')) },
    ])('lecture en échec ($label) : erreur reconstruite sans canari, rien dans les journaux', async ({ respond }) => {
      mockFetch.mockImplementationOnce(respond)

      const { readStackDeployStatus } = await import('../../services/portainer')
      const err = await caught(readStackDeployStatus(10))

      expect(err.message).toMatch(/stack 10 deployment status/)
      expect(await errorText(err)).not.toContain('canari')
      expect(everythingLogged()).not.toContain('canari')
    })

    it('clé refusée → PORTAINER_AUTH_FAILED propagé tel quel', async () => {
      mockFetch.mockImplementationOnce(() => jsonResponse({}, 401))

      const { readStackDeployStatus } = await import('../../services/portainer')
      await expect(readStackDeployStatus(10)).rejects.toThrow('PORTAINER_AUTH_FAILED')
    })
  })

  describe('getStacksForEnvironment : Id de conteneur', () => {
    it('chaque service porte l\'Id de son conteneur (containers/json)', async () => {
      const containerId = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
      mockFetch
        .mockImplementationOnce(() => jsonResponse([{
          Id: containerId, Names: ['/myapp-web-1'], Image: 'nginx:1.27', ImageID: 'sha256:aaa', State: 'running',
          Labels: { 'com.docker.compose.project': 'myapp', 'com.docker.compose.service': 'web' },
        }]))
        .mockImplementationOnce(() => jsonResponse([portainerStack()]))

      const { getStacksForEnvironment } = await import('../../services/portainer')
      const [stack] = await getStacksForEnvironment(1)

      expect(stack?.services[0]?.containerId).toBe(containerId)
      expect(JSON.stringify(stack)).not.toContain(CANARY_ENV)
    })
  })
})
