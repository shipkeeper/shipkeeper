import { describe, it, expect, vi, beforeEach } from 'vitest'
import { Writable } from 'node:stream'

// Lecture des corps JSON des réponses Portainer : un JSON invalide lève un SyntaxError dont le message
// cite un extrait du corps (liste des stacks et stack : Env ; inspection d'image : Config.Env ; fichier
// compose ; liste des conteneurs). Ce message ne doit atteindre ni une erreur levée, ni une valeur
// retournée, ni un journal. Journaux : vrai Pino (niveau trace), sortie capturée.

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

const CANARY = 'canari-json-5d1e8a'
// Corps invalide qui commence par le canari : le SyntaxError le cite (« Unexpected token 'c', "canari-js"... »).
const LEAKY_BODY = `${CANARY} {"Env":[{"name":"DB_PASSWORD","value":"${CANARY}"}]`

function jsonResponse(data: unknown, status = 200) {
  return Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(data),
    text: () => Promise.resolve(JSON.stringify(data)),
  } as Response)
}

function leakyResponse() {
  return Promise.resolve({
    ok: true,
    status: 200,
    json: () => Promise.resolve(JSON.parse(LEAKY_BODY) as unknown),
    text: () => Promise.resolve(LEAKY_BODY),
  } as Response)
}

async function settle(promise: Promise<unknown>): Promise<{ value: unknown; error: Error | null }> {
  return promise.then(value => ({ value, error: null }), (e: unknown) => ({ value: undefined, error: e as Error }))
}

async function leaked(outcome: { value: unknown; error: Error | null }): Promise<string> {
  const { describeError } = await import('../../lib/describeError')
  const { error } = outcome
  const errorParts = error === null ? [] : [error.message, error.stack, describeError(error), { ...error }]
  return JSON.stringify([outcome.value instanceof Map ? [...outcome.value] : outcome.value, errorParts, pinoLines.join('')])
}

describe('corps JSON illisible d\'une réponse Portainer : jamais cité', () => {
  beforeEach(() => {
    mockFetch.mockReset()
    pinoLines.length = 0
  })

  it('préalable : le SyntaxError de JSON.parse cite bien le début du corps', () => {
    const error = (() => { try { JSON.parse(LEAKY_BODY) } catch (e) { return e as Error } })()
    expect(error?.message).toContain('canari')
  })

  it.each([
    { label: 'liste des stacks (Env)', order: ['containers', 'leaky'] as const },
    { label: 'liste des conteneurs', order: ['leaky', 'stacks'] as const },
  ])('getStacksForEnvironment, $label illisible : StacksReadError sans le corps, journaux propres', async ({ order }) => {
    const respond = { containers: () => jsonResponse([]), stacks: () => jsonResponse([]), leaky: leakyResponse }
    mockFetch.mockImplementationOnce(respond[order[0]]).mockImplementationOnce(respond[order[1]])

    const { getStacksForEnvironment } = await import('../../services/portainer')
    const { StacksReadError } = await import('../../lib/stacksReadError')
    const outcome = await settle(getStacksForEnvironment(1))

    expect(outcome.error).toBeInstanceOf(StacksReadError)
    expect(await leaked(outcome)).not.toContain('canari')
  })

  it('getStackFile, fichier compose illisible : erreur sans le corps', async () => {
    mockFetch.mockImplementationOnce(leakyResponse)

    const { getStackFile } = await import('../../services/portainer')
    const outcome = await settle(getStackFile(10))

    expect(outcome.error).not.toBeNull()
    expect(await leaked(outcome)).not.toContain('canari')
  })

  it('redeployStack, fichier compose illisible (première lecture du hissage) : erreur sans le corps, aucun PUT', async () => {
    mockFetch.mockImplementationOnce(leakyResponse)

    const { redeployStack } = await import('../../services/portainer')
    const outcome = await settle(redeployStack(10, 1))

    expect(outcome.error).not.toBeNull()
    expect(await leaked(outcome)).not.toContain('canari')
    expect((mockFetch.mock.calls as [string, RequestInit | undefined][]).filter(([, init]) => init?.method === 'PUT')).toHaveLength(0)
  })

  it('getImageInspection, inspection illisible (Config.Env) : null, journaux propres', async () => {
    mockFetch.mockImplementationOnce(leakyResponse)

    const { getImageInspection } = await import('../../services/portainer')
    const outcome = await settle(getImageInspection(1, 'sha256:abc'))

    expect(outcome.value).toBeNull()
    expect(await leaked(outcome)).not.toContain('canari')
  })

  it('getEnvironmentPlatform, docker/info illisible : null, journaux propres', async () => {
    mockFetch.mockImplementationOnce(leakyResponse)

    const { getEnvironmentPlatform } = await import('../../services/portainer')
    const outcome = await settle(getEnvironmentPlatform(1))

    expect(outcome.value).toBeNull()
    expect(await leaked(outcome)).not.toContain('canari')
  })

  it('getContainerDigests, liste des conteneurs illisible : Map vide, journaux propres', async () => {
    mockFetch.mockImplementationOnce(leakyResponse)

    const { getContainerDigests } = await import('../../services/portainer')
    const outcome = await settle(getContainerDigests(1))

    expect(outcome.value).toEqual(new Map())
    expect(await leaked(outcome)).not.toContain('canari')
  })

  it('getEnvironments et getEnvironment, liste des stacks illisible (comptage) : 0 stack, journaux propres', async () => {
    mockFetch
      .mockImplementationOnce(() => jsonResponse([{ Id: 1, Name: 'local', Status: 1 }]))
      .mockImplementationOnce(leakyResponse)
      .mockImplementationOnce(() => jsonResponse({ Id: 1, Name: 'local', Status: 1 }))
      .mockImplementationOnce(leakyResponse)

    const portainer = await import('../../services/portainer')
    const all = await settle(portainer.getEnvironments())
    const one = await settle(portainer.getEnvironment(1))

    expect(all.value).toEqual([expect.objectContaining({ id: 1, stackCount: 0 })])
    expect(one.value).toEqual(expect.objectContaining({ id: 1, stackCount: 0 }))
    expect(await leaked(all)).not.toContain('canari')
    expect(await leaked(one)).not.toContain('canari')
  })

  it('checkPortainer, /api/system/status illisible : unreachable, detail sans le corps', async () => {
    mockFetch.mockImplementationOnce(leakyResponse)

    const { checkPortainer } = await import('../../services/portainer')
    const outcome = await settle(checkPortainer())

    expect(outcome.value).toEqual(expect.objectContaining({ status: 'unreachable' }))
    expect(await leaked(outcome)).not.toContain('canari')
  })

  // Une coupure pendant la lecture du corps (undici « terminated », cause réseau) ne cite pas le corps :
  // elle reste propagée telle quelle, pour le diagnostic.
  it('coupure réseau pendant la lecture du corps : erreur d\'origine conservée', async () => {
    const cut = new TypeError('terminated', { cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }) })
    mockFetch.mockImplementationOnce(() => Promise.resolve({ ok: true, status: 200, json: () => Promise.reject(cut) } as Response))

    const { getStackFile } = await import('../../services/portainer')
    await expect(getStackFile(10)).rejects.toBe(cut)
  })
})

// Corps d'une réponse d'erreur (non 2xx) à une lecture GET : jamais journalisé ni attaché à l'erreur, quelle que soit sa
// forme (portainerRequest, docs/dev/security-rules.md). Le PUT de redéploiement est couvert par
// portainer.deployTracking.test.ts ; ces cas couvrent les lectures, qui passent par le même chemin.
describe('corps d\'une réponse d\'erreur à une lecture GET : jamais cité', () => {
  const ERROR_CANARY = 'canari-get-error-3f7b21'

  function errorResponse(body: string, status: number, contentType: string) {
    return Promise.resolve({
      ok: false,
      status,
      headers: new Headers({ 'content-type': contentType }),
      json: () => Promise.resolve(JSON.parse(body) as unknown),
      text: () => Promise.resolve(body),
    } as unknown as Response)
  }

  const ERROR_BODIES = [
    {
      label: '500 de Portainer, details cite le canari',
      respond: () => errorResponse(JSON.stringify({ message: 'Unable to retrieve stacks', details: `bad value ${ERROR_CANARY}` }), 500, 'application/json'),
    },
    {
      label: '500 au JSON imbriqué (Env au second niveau)',
      respond: () => errorResponse(JSON.stringify({ stack: { Env: [{ name: 'DB_PASSWORD', value: ERROR_CANARY }] } }), 500, 'application/json'),
    },
    {
      label: '502 d\'un intermédiaire, page HTML',
      respond: () => errorResponse(`<html><body>Bad gateway ${ERROR_CANARY}</body></html>`, 502, 'text/html'),
    },
  ]

  beforeEach(() => {
    mockFetch.mockReset()
    pinoLines.length = 0
  })

  it.each(ERROR_BODIES)('getStacksForEnvironment ($label) : StacksReadError sans le corps, journaux propres', async ({ respond }) => {
    mockFetch.mockImplementation(respond)

    const { getStacksForEnvironment } = await import('../../services/portainer')
    const { StacksReadError } = await import('../../lib/stacksReadError')
    const outcome = await settle(getStacksForEnvironment(1))

    expect(outcome.error).toBeInstanceOf(StacksReadError)
    expect(pinoLines.join('')).toContain('Portainer request failed')
    expect(await leaked(outcome)).not.toContain('canari')
  })

  it.each(ERROR_BODIES)('getStackFile ($label) : erreur sans le corps, journaux propres', async ({ respond }) => {
    mockFetch.mockImplementation(respond)

    const { getStackFile } = await import('../../services/portainer')
    const outcome = await settle(getStackFile(10))

    expect(outcome.error?.message).toMatch(/^PORTAINER_HTTP_ERROR_50[02]$/)
    expect(outcome.error).not.toHaveProperty('portainerResponse')
    expect(await leaked(outcome)).not.toContain('canari')
  })
})
