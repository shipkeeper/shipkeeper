import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('../../config/env', () => ({
  env: {
    PORTAINER_URL: 'http://portainer.test',
    SHIPKEEPER_STACK_NAME: 'shipkeeper',
    EXCLUDED_STACKS: 'test-excluded',
  },
}))

vi.mock('../../logger', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
  },
}))

// Options de chaque Agent undici construit par portainer.ts : le délai du PUT de redéploiement passe
// par un dispatcher dédié (headersTimeout / bodyTimeout), le délai par défaut d'undici étant de 300 s.
// Le PUT part par le fetch du paquet undici (seul à accepter cet Agent sans conversion de type) : il est
// redirigé vers le même mockFetch que le fetch global, undiciFetch gardant la trace de ses propres appels.
const { agentOptions, mockFetch, undiciFetch } = vi.hoisted(() => {
  const mockFetch = vi.fn()
  return { agentOptions: [] as unknown[], mockFetch, undiciFetch: vi.fn((...args: unknown[]) => mockFetch(...args) as unknown) }
})
vi.mock('undici', async importOriginal => {
  const actual = await importOriginal<typeof import('undici')>()
  class RecordingAgent extends actual.Agent {
    constructor(options?: ConstructorParameters<typeof actual.Agent>[0]) {
      agentOptions.push(options)
      super(options)
    }
  }
  return { ...actual, Agent: RecordingAgent, fetch: undiciFetch }
})

// Set API key in env before importing module
process.env['PORTAINER_API_KEY'] = 'test-secret-key-12345'

vi.stubGlobal('fetch', mockFetch)

function mockJsonResponse(data: unknown, status = 200) {
  return Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(data),
  } as Response)
}

function mockNetworkError() {
  return Promise.reject(new Error('connect ECONNREFUSED'))
}

const containerWithLabel = {
  Names: ['/myapp_web_1'],
  Image: 'nginx:latest',
  ImageID: 'sha256:abc123',
  State: 'running',
  Labels: { 'com.docker.compose.project': 'myapp' },
  ImageManifestDescriptor: { digest: 'sha256:abc123' },
}

const containerWithoutLabel = {
  Names: ['/standalone'],
  Image: 'redis:7',
  ImageID: 'sha256:def456',
  State: 'running',
  Labels: {},
}

const portainerStack = {
  Id: 10,
  Name: 'myapp',
  EndpointId: 1,
  Status: 1,
  Env: ['DB_PASS=secret'],
}

describe('portainer service', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  describe('getEnvironments', () => {
    it('retourne les environnements mappés depuis Portainer', async () => {
      mockFetch
        .mockImplementationOnce(() =>
          mockJsonResponse([{ Id: 1, Name: 'prod', Status: 1, Env: ['SECRET=x'] }])
        )
        .mockImplementationOnce(() =>
          mockJsonResponse([{ Id: 10, Name: 'myapp', EndpointId: 1, Status: 1 }])
        )

      const { getEnvironments } = await import('../../services/portainer')
      const envs = await getEnvironments()

      expect(envs).toHaveLength(1)
      expect(envs[0]).toMatchObject({ id: 1, name: 'prod', status: 1 })
      expect(envs[0]?.stackCount).toBe(1)
    })

    it('retourne [] si Portainer est hors ligne (ECONNREFUSED)', async () => {
      mockFetch.mockImplementationOnce(() => mockNetworkError())

      const { getEnvironments } = await import('../../services/portainer')
      const envs = await getEnvironments()
      expect(envs).toEqual([])
    })

    it('filtre le champ Env des réponses Portainer', async () => {
      mockFetch
        .mockImplementationOnce(() =>
          mockJsonResponse([{ Id: 1, Name: 'prod', Status: 1, Env: ['SECRET=mypassword'] }])
        )
        .mockImplementationOnce(() => mockJsonResponse([]))

      const { getEnvironments } = await import('../../services/portainer')
      const envs = await getEnvironments()

      const serialized = JSON.stringify(envs)
      expect(serialized).not.toContain('mypassword')
      expect(serialized).not.toContain('SECRET')
    })
  })

  describe('getStackIdentity', () => {
    it("renvoie le Name et l'EndpointId relus dans Portainer", async () => {
      mockFetch.mockImplementationOnce(() => mockJsonResponse({ Id: 7, Name: 'vraie-stack', EndpointId: 3, Env: [{ name: 'A', value: 'b' }] }))

      const { getStackIdentity } = await import('../../services/portainer')

      await expect(getStackIdentity(7)).resolves.toEqual({ name: 'vraie-stack', environmentId: 3 })
    })

    it.each([
      { title: 'forme inattendue', response: () => mockJsonResponse({ Id: 7, Env: [{ name: 'A', value: 'secret-env' }] }) },
      { title: 'EndpointId absent', response: () => mockJsonResponse({ Id: 7, Name: 'vraie-stack' }) },
      { title: 'EndpointId à 0', response: () => mockJsonResponse({ Id: 7, Name: 'vraie-stack', EndpointId: 0 }) },
      { title: 'réponse null', response: () => mockJsonResponse(null) },
      { title: 'erreur réseau', response: () => mockNetworkError() },
    ])('$title → E018, sans rien citer de la réponse', async ({ response }) => {
      mockFetch.mockImplementationOnce(response)

      const { getStackIdentity } = await import('../../services/portainer')
      const error = await getStackIdentity(7).catch((err: unknown) => err as Error)

      expect((error as Error).message).toContain('errors.md#e018')
      expect((error as Error).message).not.toContain('secret-env')
    })

    it('clé refusée → PORTAINER_AUTH_FAILED conservé', async () => {
      mockFetch.mockImplementationOnce(() => mockJsonResponse({}, 401))

      const { getStackIdentity } = await import('../../services/portainer')

      await expect(getStackIdentity(7)).rejects.toThrow('PORTAINER_AUTH_FAILED')
    })
  })

  describe('getStacksForEnvironment', () => {
    it.each([
      { title: 'GitConfig présent', fields: { GitConfig: { URL: 'https://git.test/repo.git' } }, expected: true },
      { title: 'AutoUpdate seul', fields: { AutoUpdate: { Interval: '5m' } }, expected: true },
      { title: 'GitConfig et AutoUpdate null', fields: { GitConfig: null, AutoUpdate: null }, expected: false },
      { title: 'champs absents', fields: {}, expected: false },
    ])('gitManaged : $title → $expected', async ({ fields, expected }) => {
      mockFetch
        .mockImplementationOnce(() => mockJsonResponse([containerWithLabel]))
        .mockImplementationOnce(() => mockJsonResponse([{ ...portainerStack, ...fields }]))

      const { getStacksForEnvironment } = await import('../../services/portainer')
      const [stack] = await getStacksForEnvironment(1)

      expect(stack?.gitManaged).toBe(expected)
      expect(stack).not.toHaveProperty('GitConfig')
      expect(stack).not.toHaveProperty('AutoUpdate')
    })

    it('gitManaged : false pour une stack non gérée par Portainer, sans appel supplémentaire', async () => {
      mockFetch
        .mockImplementationOnce(() => mockJsonResponse([containerWithLabel]))
        .mockImplementationOnce(() => mockJsonResponse([]))

      const { getStacksForEnvironment } = await import('../../services/portainer')
      const [stack] = await getStacksForEnvironment(1)

      expect(stack?.gitManaged).toBe(false)
      expect(mockFetch).toHaveBeenCalledTimes(2)
    })

    it('retourne [] si aucun container avec label compose', async () => {
      mockFetch
        .mockImplementationOnce(() => mockJsonResponse([containerWithoutLabel]))
        .mockImplementationOnce(() => mockJsonResponse([portainerStack]))

      const { getStacksForEnvironment } = await import('../../services/portainer')
      const stacks = await getStacksForEnvironment(1)

      expect(stacks).toEqual([])
    })

    it('groupe les containers par label et retourne DiscoveredStack[]', async () => {
      const secondContainer = {
        Names: ['/myapp_db_1'],
        Image: 'postgres:16',
        ImageID: 'sha256:ghi789',
        State: 'running',
        Labels: { 'com.docker.compose.project': 'myapp' },
      }

      mockFetch
        .mockImplementationOnce(() => mockJsonResponse([containerWithLabel, secondContainer]))
        .mockImplementationOnce(() => mockJsonResponse([portainerStack]))

      const { getStacksForEnvironment } = await import('../../services/portainer')
      const stacks = await getStacksForEnvironment(1)

      expect(stacks).toHaveLength(1)
      expect(stacks[0]?.name).toBe('myapp')
      expect(stacks[0]?.isManaged).toBe(true)
      expect(stacks[0]?.portainerStackId).toBe(10)
      expect(stacks[0]?.services).toHaveLength(2)
    })

    it('isManaged: false si stack absente de l\'API stacks', async () => {
      mockFetch
        .mockImplementationOnce(() => mockJsonResponse([containerWithLabel]))
        .mockImplementationOnce(() => mockJsonResponse([]))

      const { getStacksForEnvironment } = await import('../../services/portainer')
      const stacks = await getStacksForEnvironment(1)

      expect(stacks).toHaveLength(1)
      expect(stacks[0]?.isManaged).toBe(false)
      expect(stacks[0]?.portainerStackId).toBeNull()
    })

    it('extrait le digest depuis ImageManifestDescriptor', async () => {
      mockFetch
        .mockImplementationOnce(() => mockJsonResponse([containerWithLabel]))
        .mockImplementationOnce(() => mockJsonResponse([portainerStack]))

      const { getStacksForEnvironment } = await import('../../services/portainer')
      const stacks = await getStacksForEnvironment(1)

      expect(stacks[0]?.services[0]?.digest).toBe('sha256:abc123')
    })

    it('digest est null si ImageManifestDescriptor absent', async () => {
      const containerNoDigest = { ...containerWithLabel }
      delete (containerNoDigest as Record<string, unknown>)['ImageManifestDescriptor']

      mockFetch
        .mockImplementationOnce(() => mockJsonResponse([containerNoDigest]))
        .mockImplementationOnce(() => mockJsonResponse([portainerStack]))

      const { getStacksForEnvironment } = await import('../../services/portainer')
      const stacks = await getStacksForEnvironment(1)

      expect(stacks[0]?.services[0]?.digest).toBeNull()
    })

    // Avant 2026-11-08 : [] ou toutes les stacks « non gérées » - un environnement illisible passait
    // pour vide (sondage « success, 0 stack », notification « tout est à jour »).
    it.each([
      { title: 'API containers hors ligne', mocks: [() => mockNetworkError()] },
      { title: 'API containers en erreur HTTP 500', mocks: [() => mockJsonResponse({ message: 'boom' }, 500)] },
      { title: 'API containers : clé refusée (401)', mocks: [() => mockJsonResponse({ message: 'Unauthorized' }, 401)] },
      { title: 'API stacks hors ligne (conteneurs lus)', mocks: [() => mockJsonResponse([containerWithLabel]), () => mockNetworkError()] },
    ])('$title → StacksReadError (E022), jamais une liste vide ou dégradée', async ({ mocks }) => {
      for (const m of mocks) mockFetch.mockImplementationOnce(m)

      const { getStacksForEnvironment } = await import('../../services/portainer')
      const { StacksReadError } = await import('../../lib/stacksReadError')
      const result = getStacksForEnvironment(1)

      await expect(result).rejects.toBeInstanceOf(StacksReadError)
      await expect(result).rejects.toMatchObject({ environmentId: 1 })
    })

    it('Env jamais exposé dans le résultat', async () => {
      mockFetch
        .mockImplementationOnce(() => mockJsonResponse([containerWithLabel]))
        .mockImplementationOnce(() => mockJsonResponse([portainerStack]))

      const { getStacksForEnvironment } = await import('../../services/portainer')
      const stacks = await getStacksForEnvironment(1)

      const serialized = JSON.stringify(stacks)
      expect(serialized).not.toContain('DB_PASS')
      expect(serialized).not.toContain('secret')
    })

    it('strips le préfixe / des noms de containers', async () => {
      mockFetch
        .mockImplementationOnce(() => mockJsonResponse([containerWithLabel]))
        .mockImplementationOnce(() => mockJsonResponse([]))

      const { getStacksForEnvironment } = await import('../../services/portainer')
      const stacks = await getStacksForEnvironment(1)

      expect(stacks[0]?.services[0]?.containerName).toBe('myapp_web_1')
    })

    it('capture le label com.docker.compose.service dans composeService', async () => {
      const containerWithServiceLabel = {
        ...containerWithLabel,
        Labels: { 'com.docker.compose.project': 'myapp', 'com.docker.compose.service': 'web' },
      }
      mockFetch
        .mockImplementationOnce(() => mockJsonResponse([containerWithServiceLabel]))
        .mockImplementationOnce(() => mockJsonResponse([]))

      const { getStacksForEnvironment } = await import('../../services/portainer')
      const stacks = await getStacksForEnvironment(1)

      expect(stacks[0]?.services[0]?.composeService).toBe('web')
    })

    it('composeService absent (label manquant) → undefined, pas de crash', async () => {
      mockFetch
        .mockImplementationOnce(() => mockJsonResponse([containerWithLabel]))
        .mockImplementationOnce(() => mockJsonResponse([]))

      const { getStacksForEnvironment } = await import('../../services/portainer')
      const stacks = await getStacksForEnvironment(1)

      expect(stacks[0]?.services[0]?.composeService).toBeUndefined()
    })
  })

  describe('getStackFile', () => {
    it('récupère StackFileContent via GET /api/stacks/:id/file', async () => {
      mockFetch.mockImplementationOnce(() =>
        mockJsonResponse({ StackFileContent: 'services:\n  app:\n    image: nginx' })
      )

      const { getStackFile } = await import('../../services/portainer')
      const content = await getStackFile(10)

      expect(content).toBe('services:\n  app:\n    image: nginx')
      expect(mockFetch.mock.calls[0]?.[0]).toContain('/api/stacks/10/file')
    })
  })

  describe('redeployStack - préservation de l\'état de la stack', () => {
    const STACK_FILE = 'version: "3"\nservices:\n  app:\n    image: nginx'
    const SECRET = 's3cr3t-db-password-value'
    const stackEnv = [
      { name: 'DB_PASSWORD', value: SECRET },
      { name: 'EMPTY_ALLOWED', value: '' },
    ]

    function stackState(overrides: Record<string, unknown> = {}) {
      return { Id: 10, Name: 'myapp', Env: stackEnv, Option: { Prune: true }, GitConfig: null, AutoUpdate: null, ...overrides }
    }

    function textResponse(body: string, status = 200) {
      return Promise.resolve({
        ok: status >= 200 && status < 300,
        status,
        json: () => Promise.resolve(JSON.parse(body) as unknown),
        text: () => Promise.resolve(body),
      } as Response)
    }

    function putCalls() {
      return (mockFetch.mock.calls as [string, RequestInit | undefined][]).filter(([, init]) => init?.method === 'PUT')
    }

    function putBody(): Record<string, unknown> {
      const [, init] = putCalls()[0]
      return JSON.parse(init?.body as string) as Record<string, unknown>
    }

    async function loggedEverything(): Promise<string> {
      const { logger } = await import('../../logger')
      const l = logger as unknown as Record<'info' | 'warn' | 'error' | 'fatal', ReturnType<typeof vi.fn>>
      return JSON.stringify([l.info.mock.calls, l.warn.mock.calls, l.error.mock.calls, l.fatal.mock.calls])
    }

    beforeEach(() => {
      mockFetch.mockReset()
    })

    it('lit la stack juste avant le PUT et renvoie exactement l\'Env lu, et Option.Prune', async () => {
      mockFetch
        .mockImplementationOnce(() => mockJsonResponse({ StackFileContent: STACK_FILE }))
        .mockImplementationOnce(() => mockJsonResponse(stackState()))
        .mockImplementationOnce(() => mockJsonResponse({}))

      const { redeployStack } = await import('../../services/portainer')
      await redeployStack(10, 1)

      const urls = (mockFetch.mock.calls as [string, RequestInit | undefined][]).map(([url, init]) => `${init?.method ?? 'GET'} ${url}`)
      expect(urls).toEqual([
        'GET http://portainer.test/api/stacks/10/file',
        'GET http://portainer.test/api/stacks/10',
        'PUT http://portainer.test/api/stacks/10?endpointId=1',
      ])
      expect(putBody()).toEqual({ stackFileContent: STACK_FILE, env: stackEnv, prune: true, pullImage: true })
    })

    it.each([
      { label: 'Env vide', Env: [] },
      { label: 'Env null (stack créée sans variables)', Env: null },
    ])('stack sans variables ($label) → Env renvoyé tel quel', async ({ Env }) => {
      mockFetch
        .mockImplementationOnce(() => mockJsonResponse({ StackFileContent: STACK_FILE }))
        .mockImplementationOnce(() => mockJsonResponse(stackState({ Env, Option: null })))
        .mockImplementationOnce(() => mockJsonResponse({}))

      const { redeployStack } = await import('../../services/portainer')
      await redeployStack(10, 1)

      expect(putBody()['env']).toEqual(Env)
      expect(putBody()['prune']).toBe(false)
    })

    it.each([
      { label: 'erreur HTTP 500', respond: () => mockJsonResponse({ message: 'boom' }, 500) },
      { label: 'erreur réseau', respond: () => Promise.reject(new TypeError('fetch failed')) },
      { label: 'JSON invalide', respond: () => textResponse('{"Env":[{"name":"DB"') },
      { label: 'forme inattendue (Env absent)', respond: () => mockJsonResponse({ Id: 10, Name: 'myapp' }) },
      { label: 'forme inattendue (Env non conforme)', respond: () => mockJsonResponse(stackState({ Env: ['DB_PASSWORD=x'] })) },
    ])('lecture de la stack en échec ($label) → aucun PUT, message E018 explicite', async ({ respond }) => {
      mockFetch
        .mockImplementationOnce(() => mockJsonResponse({ StackFileContent: STACK_FILE }))
        .mockImplementationOnce(respond)

      const { redeployStack } = await import('../../services/portainer')
      await expect(redeployStack(10, 1)).rejects.toThrow(/redeploy aborted, nothing was sent \(see docs\/errors\.md#e018\)/)
      expect(putCalls()).toHaveLength(0)
    })

    it('401 à la lecture → PORTAINER_AUTH_FAILED propagé tel quel, aucun PUT', async () => {
      mockFetch
        .mockImplementationOnce(() => mockJsonResponse({ StackFileContent: STACK_FILE }))
        .mockImplementationOnce(() => mockJsonResponse({}, 401))

      const { redeployStack } = await import('../../services/portainer')
      await expect(redeployStack(10, 1)).rejects.toThrow('PORTAINER_AUTH_FAILED')
      expect(putCalls()).toHaveLength(0)
    })

    it.each([
      { label: 'GitConfig (≤ 2.39 et 2.45)', overrides: { GitConfig: { URL: 'https://git.example/repo.git' } } },
      { label: 'AutoUpdate', overrides: { AutoUpdate: { Interval: '5m' } } },
    ])('stack déployée depuis Git ($label) → aucun PUT, message E019', async ({ overrides }) => {
      mockFetch
        .mockImplementationOnce(() => mockJsonResponse({ StackFileContent: STACK_FILE }))
        .mockImplementationOnce(() => mockJsonResponse(stackState(overrides)))

      const { redeployStack } = await import('../../services/portainer')
      await expect(redeployStack(10, 1)).rejects.toThrow(/deployed from Git.*\(see docs\/errors\.md#e019\)/)
      expect(putCalls()).toHaveLength(0)
    })

    // Sans délai explicite, undici coupe à 300 s (headersTimeout / bodyTimeout) : sur Portainer ≤ 2.40, un PUT
    // dont le pull dépasse 5 min devenait un faux échec, alors que Portainer terminait le déploiement.
    describe('délai du PUT : 20 min, les autres appels inchangés', () => {
      const TWENTY_MINUTES_MS = 20 * 60 * 1000

      it('le PUT porte un AbortSignal de 20 min et un dispatcher dont headersTimeout et bodyTimeout valent 20 min', async () => {
        const timeoutSpy = vi.spyOn(AbortSignal, 'timeout')
        mockFetch
          .mockImplementationOnce(() => mockJsonResponse({ StackFileContent: STACK_FILE }))
          .mockImplementationOnce(() => mockJsonResponse(stackState()))
          .mockImplementationOnce(() => mockJsonResponse({}))

        const { redeployStack } = await import('../../services/portainer')
        await redeployStack(10, 1)

        const [, init] = putCalls()[0]
        const putInit = init as RequestInit & { dispatcher?: unknown }
        expect(putInit.signal).toBeInstanceOf(AbortSignal)
        expect(timeoutSpy).toHaveBeenCalledWith(TWENTY_MINUTES_MS)
        const { Agent } = await import('undici')
        expect(putInit.dispatcher).toBeInstanceOf(Agent)
        expect(agentOptions).toContainEqual({ headersTimeout: TWENTY_MINUTES_MS, bodyTimeout: TWENTY_MINUTES_MS })
        // Le PUT, et lui seul, part par le fetch du paquet undici, qui honore cet Agent.
        expect((undiciFetch.mock.calls as [string, RequestInit | undefined][]).map(([url, init]) => `${init?.method ?? 'GET'} ${url}`))
          .toEqual(['PUT http://portainer.test/api/stacks/10?endpointId=1'])
      })

      it('aucun autre appel Portainer ne reçoit ce délai ni ce dispatcher (lectures du hissage, découverte, environnements)', async () => {
        mockFetch
          .mockImplementationOnce(() => mockJsonResponse({ StackFileContent: STACK_FILE }))
          .mockImplementationOnce(() => mockJsonResponse(stackState()))
          .mockImplementationOnce(() => mockJsonResponse({}))
          .mockImplementationOnce(() => mockJsonResponse([containerWithLabel]))
          .mockImplementationOnce(() => mockJsonResponse([portainerStack]))
          .mockImplementationOnce(() => mockJsonResponse([{ Id: 1, Name: 'local', Status: 1 }]))
          .mockImplementationOnce(() => mockJsonResponse([portainerStack]))

        const portainer = await import('../../services/portainer')
        await portainer.redeployStack(10, 1)
        await portainer.getStacksForEnvironment(1)
        await portainer.getEnvironments()

        const calls = mockFetch.mock.calls as [string, (RequestInit & { dispatcher?: unknown }) | undefined][]
        const others = calls.filter(([, init]) => init?.method !== 'PUT')
        expect(others).toHaveLength(6)
        for (const [, init] of others) {
          expect(init?.signal).toBeUndefined()
          expect(init?.dispatcher).toBeUndefined()
        }
      })
    })

    describe('non-fuite des valeurs de Env', () => {
      it('succès : aucune valeur de Env dans les logs ni dans la valeur de retour', async () => {
        mockFetch
          .mockImplementationOnce(() => mockJsonResponse({ StackFileContent: STACK_FILE }))
          .mockImplementationOnce(() => mockJsonResponse(stackState()))
          .mockImplementationOnce(() => mockJsonResponse({}))

        const { redeployStack } = await import('../../services/portainer')
        const result = await redeployStack(10, 1)

        // redeployStack renvoie UpdateDate d'avant le PUT et le statut lu dans la réponse : rien d'Env.
        expect(JSON.stringify(result)).not.toContain(SECRET)
        expect(await loggedEverything()).not.toContain(SECRET)
      })

      it('PUT refusé avec un corps qui cite une valeur de Env → corps ni journalisé ni attaché à l\'erreur', async () => {
        mockFetch
          .mockImplementationOnce(() => mockJsonResponse({ StackFileContent: STACK_FILE }))
          .mockImplementationOnce(() => mockJsonResponse(stackState()))
          .mockImplementationOnce(() =>
            textResponse(JSON.stringify({ message: 'Failed to deploy', details: `invalid value "${SECRET}" for port` }), 500)
          )

        const { redeployStack } = await import('../../services/portainer')
        const { describeError } = await import('../../lib/describeError')
        const err = await redeployStack(10, 1).catch((e: unknown) => e as Error & { portainerResponse?: string })

        expect(err.message).toBe('PORTAINER_HTTP_ERROR_500')
        expect(err).not.toHaveProperty('portainerResponse')
        expect(JSON.stringify([err.message, describeError(err), { ...err }])).not.toContain(SECRET)
        expect(await loggedEverything()).not.toContain(SECRET)
      })

      it('secret contenant un guillemet et un antislash, cité échappé dans un corps d\'erreur JSON du PUT → absent sous toutes ses formes', async () => {
        const TRICKY = 'pa"ss\\w0rd-tricky'
        const escaped = JSON.stringify(TRICKY).slice(1, -1)
        const errorBody = JSON.stringify({ message: 'Failed to deploy', details: `bad value "${TRICKY}"` })
        expect(errorBody).toContain(escaped)
        expect(errorBody).not.toContain(TRICKY)

        mockFetch
          .mockImplementationOnce(() => mockJsonResponse({ StackFileContent: STACK_FILE }))
          .mockImplementationOnce(() => mockJsonResponse(stackState({ Env: [{ name: 'DB_PASSWORD', value: TRICKY }] })))
          .mockImplementationOnce(() => textResponse(errorBody, 500))

        const { redeployStack } = await import('../../services/portainer')
        const err = await redeployStack(10, 1).catch((e: unknown) => e as Error & { portainerResponse?: string })

        expect(err).not.toHaveProperty('portainerResponse')
        for (const form of [TRICKY, escaped, 'pa\\"ss', 'w0rd-tricky']) {
          expect(JSON.stringify({ ...err })).not.toContain(form)
          expect(await loggedEverything()).not.toContain(form)
        }
      })

      it('JSON invalide à la lecture (le SyntaxError cite le début du corps) → ni l\'erreur levée ni sa chaîne de causes ne le contiennent', async () => {
        // Le message d'un SyntaxError JSON cite les ~10 premiers caractères du corps : une valeur
        // de Env en tête de réponse y apparaîtrait telle quelle.
        const LEAKY_BODY = 'pw9 leak'
        const rawSyntaxError = (() => { try { JSON.parse(LEAKY_BODY) } catch (e) { return e as Error } })()
        expect(rawSyntaxError?.message).toContain(LEAKY_BODY)

        mockFetch
          .mockImplementationOnce(() => mockJsonResponse({ StackFileContent: STACK_FILE }))
          .mockImplementationOnce(() =>
            Promise.resolve({
              ok: true,
              status: 200,
              json: () => Promise.resolve(JSON.parse(LEAKY_BODY) as unknown),
              text: () => Promise.resolve(LEAKY_BODY),
            } as Response)
          )

        const { redeployStack } = await import('../../services/portainer')
        const { describeError } = await import('../../lib/describeError')
        const err = await redeployStack(10, 1).catch((e: unknown) => e as Error)

        expect(err.message).toMatch(/\(see docs\/errors\.md#e018\)/)
        expect(JSON.stringify([err.message, describeError(err)])).not.toContain('pw9')
        expect(await loggedEverything()).not.toContain('pw9')
        expect(putCalls()).toHaveLength(0)
      })
    })
  })

  describe('getEnvironmentPlatform', () => {
    it("mappe x86_64 → amd64/linux", async () => {
      mockFetch.mockImplementationOnce(() =>
        mockJsonResponse({ Architecture: 'x86_64', OSType: 'linux' })
      )

      const { getEnvironmentPlatform } = await import('../../services/portainer')
      const platform = await getEnvironmentPlatform(7)

      expect(platform).toEqual({ architecture: 'amd64', os: 'linux' })
      expect(mockFetch.mock.calls[0]?.[0]).toContain('/api/endpoints/7/docker/info')
    })

    it("mappe aarch64 → arm64/linux", async () => {
      mockFetch.mockImplementationOnce(() =>
        mockJsonResponse({ Architecture: 'aarch64', OSType: 'linux' })
      )

      const { getEnvironmentPlatform } = await import('../../services/portainer')
      const platform = await getEnvironmentPlatform(3)

      expect(platform).toEqual({ architecture: 'arm64', os: 'linux' })
    })

    it('architecture non reconnue → null + log warn (pas de crash)', async () => {
      mockFetch.mockImplementationOnce(() =>
        mockJsonResponse({ Architecture: '', OSType: '' })
      )

      const { getEnvironmentPlatform } = await import('../../services/portainer')
      const platform = await getEnvironmentPlatform(6)

      expect(platform).toBeNull()
      const { logger } = await import('../../logger')
      expect(logger.warn).toHaveBeenCalled()
    })

    it('erreur réseau → null + log warn (pas de crash)', async () => {
      mockFetch.mockImplementationOnce(mockNetworkError)

      const { getEnvironmentPlatform } = await import('../../services/portainer')
      const platform = await getEnvironmentPlatform(1)

      expect(platform).toBeNull()
      const { logger } = await import('../../logger')
      expect(logger.warn).toHaveBeenCalled()
    })
  })

  describe('getContainerDigests', () => {
    it('retourne une Map imageName → digest', async () => {
      mockFetch.mockImplementationOnce(() =>
        mockJsonResponse([
          { Image: 'nginx:latest', ImageID: 'sha256:abc123' },
          { Image: 'redis:7', ImageID: 'sha256:def456' },
        ])
      )

      const { getContainerDigests } = await import('../../services/portainer')
      const digests = await getContainerDigests(1)

      expect(digests.get('nginx:latest')).toBe('sha256:abc123')
      expect(digests.get('redis:7')).toBe('sha256:def456')
    })

    it('retourne une Map vide si Portainer hors ligne', async () => {
      mockFetch.mockImplementationOnce(() => mockNetworkError())

      const { getContainerDigests } = await import('../../services/portainer')
      const digests = await getContainerDigests(1)
      expect(digests.size).toBe(0)
    })
  })

  describe('getImageInspection', () => {
    it('retourne repoDigests depuis RepoDigests', async () => {
      mockFetch.mockImplementationOnce(() =>
        mockJsonResponse({ RepoDigests: ['nginx@sha256:abc123'] })
      )

      const { getImageInspection } = await import('../../services/portainer')
      const inspection = await getImageInspection(1, 'sha256:localimageid')

      expect(inspection).toEqual({ repoDigests: ['nginx@sha256:abc123'] })
      expect(mockFetch.mock.calls[0]?.[0]).toContain(
        '/api/endpoints/1/docker/images/sha256%3Alocalimageid/json'
      )
    })

    it('RepoDigests absent → repoDigests: []', async () => {
      mockFetch.mockImplementationOnce(() => mockJsonResponse({}))

      const { getImageInspection } = await import('../../services/portainer')
      const inspection = await getImageInspection(1, 'sha256:localimageid')

      expect(inspection).toEqual({ repoDigests: [] })
    })

    it('erreur réseau/HTTP (non-401) → null + log warn (pas de crash)', async () => {
      mockFetch.mockImplementationOnce(() => mockJsonResponse({}, 404))

      const { getImageInspection } = await import('../../services/portainer')
      const inspection = await getImageInspection(1, 'sha256:localimageid')

      expect(inspection).toBeNull()
      const { logger } = await import('../../logger')
      expect(logger.warn).toHaveBeenCalled()
    })

    it('401 Portainer → rethrow PORTAINER_AUTH_FAILED (même pattern que getContainerDigests)', async () => {
      mockFetch.mockImplementationOnce(() => mockJsonResponse({}, 401))

      const { getImageInspection } = await import('../../services/portainer')
      await expect(getImageInspection(1, 'sha256:localimageid')).rejects.toThrow('PORTAINER_AUTH_FAILED')
    })

    it('Config.Env jamais exposé dans le résultat ni dans un appel logger (même pattern que "Env jamais exposé dans le résultat")', async () => {
      mockFetch.mockImplementationOnce(() =>
        mockJsonResponse({
          RepoDigests: [],
          Config: { Env: ['DB_PASSWORD=supersecret'] },
        })
      )

      const { getImageInspection } = await import('../../services/portainer')
      const inspection = await getImageInspection(1, 'sha256:localimageid')

      expect(JSON.stringify(inspection)).not.toContain('supersecret')
      expect(JSON.stringify(inspection)).not.toContain('Config')

      const { logger } = await import('../../logger')
      const allLoggerCalls = [
        ...(logger.info as ReturnType<typeof vi.fn>).mock.calls,
        ...(logger.warn as ReturnType<typeof vi.fn>).mock.calls,
        ...(logger.error as ReturnType<typeof vi.fn>).mock.calls,
        ...(logger.fatal as ReturnType<typeof vi.fn>).mock.calls,
      ]
      expect(JSON.stringify(allLoggerCalls)).not.toContain('supersecret')
    })
  })

  describe('sécurité', () => {
    it('should never expose API key', async () => {
      const portainerModule = await import('../../services/portainer')
      const nonFunctionExports = Object.values(portainerModule).filter(
        val => typeof val !== 'function'
      )
      nonFunctionExports.forEach(val => {
        expect(JSON.stringify(val)).not.toContain(process.env['PORTAINER_API_KEY'])
      })
    })

    it('stripEnv supprime le champ Env de tout objet', async () => {
      mockFetch
        .mockImplementationOnce(() =>
          mockJsonResponse([{ Id: 1, Name: 'test', Status: 1, Env: ['SECRET=x'] }])
        )

      const { getEnvironments } = await import('../../services/portainer')

      // Mock stacks call
      mockFetch.mockImplementationOnce(() => mockJsonResponse([]))
      const envs = await getEnvironments()
      expect(JSON.stringify(envs)).not.toContain('Env')
    })
  })

  describe('portainer 401', () => {
    it('logue un warn sans code (E002 est journalisé une fois par changement d\'état) et throw sur 401', async () => {
      mockFetch.mockImplementation(() => mockJsonResponse({}, 401))

      const { logger } = await import('../../logger')
      const { getStacksForEnvironment } = await import('../../services/portainer')

      await expect(getStacksForEnvironment(1)).rejects.toThrow('PORTAINER_AUTH_FAILED')
      expect(logger.warn).toHaveBeenCalledWith(expect.anything(), expect.stringContaining('(401)'))
      expect(logger.fatal).not.toHaveBeenCalled()
      expect(logger.error).not.toHaveBeenCalled()
    })
  })

  describe('checkPortainer - vérification seule, résultat typé', () => {
    const calledPaths = () => mockFetch.mock.calls.map(call => String(call[0]).replace('http://portainer.test', ''))

    it('version suffisante + clé acceptée → ok, via /api/system/status puis /api/users/me (jamais /api/status)', async () => {
      mockFetch
        .mockImplementationOnce(() => mockJsonResponse({ Version: '2.45.2', InstanceID: 'x' }))
        .mockImplementationOnce(() => mockJsonResponse({ Id: 1, Username: 'shipkeeper' }))
      const { checkPortainer } = await import('../../services/portainer')

      await expect(checkPortainer()).resolves.toEqual({ status: 'ok', version: '2.45.2' })
      expect(calledPaths()).toEqual(['/api/system/status', '/api/users/me'])
      for (const call of mockFetch.mock.calls) {
        const init = call[1] as RequestInit
        expect((init.headers as Record<string, string>)['X-API-Key']).toBe('test-secret-key-12345')
        expect(init.signal).toBeInstanceOf(AbortSignal)
        expect(init.method).toBeUndefined()
      }
    })

    it('Portainer injoignable → unreachable, /api/users/me non appelé', async () => {
      mockFetch.mockImplementationOnce(() => mockNetworkError())
      const { checkPortainer } = await import('../../services/portainer')

      const result = await checkPortainer()

      expect(result).toMatchObject({ status: 'unreachable', version: null })
      expect(calledPaths()).toEqual(['/api/system/status'])
    })

    it('/api/system/status en erreur HTTP → unreachable', async () => {
      mockFetch.mockImplementationOnce(() => mockJsonResponse({}, 502))
      const { checkPortainer } = await import('../../services/portainer')

      await expect(checkPortainer()).resolves.toMatchObject({ status: 'unreachable', version: null })
    })

    it('réponse sans Version exploitable → unreachable', async () => {
      mockFetch.mockImplementationOnce(() => mockJsonResponse({ Version: 'develop' }))
      const { checkPortainer } = await import('../../services/portainer')

      await expect(checkPortainer()).resolves.toMatchObject({ status: 'unreachable', version: null })
    })

    it('clé API refusée (401 sur /api/users/me) → auth_failed, version conservée', async () => {
      mockFetch
        .mockImplementationOnce(() => mockJsonResponse({ Version: '2.39.4' }))
        .mockImplementationOnce(() => mockJsonResponse({ message: 'The authorization token is invalid' }, 401))
      const { checkPortainer } = await import('../../services/portainer')

      await expect(checkPortainer()).resolves.toEqual({ status: 'auth_failed', version: '2.39.4', httpStatus: 401 })
    })

    it('clé reconnue sans les droits nécessaires (403 sur /api/users/me) → auth_failed, pas unreachable', async () => {
      mockFetch
        .mockImplementationOnce(() => mockJsonResponse({ Version: '2.39.4' }))
        .mockImplementationOnce(() => mockJsonResponse({ message: 'Access denied' }, 403))
      const { checkPortainer } = await import('../../services/portainer')

      await expect(checkPortainer()).resolves.toEqual({ status: 'auth_failed', version: '2.39.4', httpStatus: 403 })
    })

    it('/api/users/me en erreur serveur (500) → unreachable, version conservée', async () => {
      mockFetch
        .mockImplementationOnce(() => mockJsonResponse({ Version: '2.39.4' }))
        .mockImplementationOnce(() => mockJsonResponse({}, 500))
      const { checkPortainer } = await import('../../services/portainer')

      await expect(checkPortainer()).resolves.toMatchObject({ status: 'unreachable', version: '2.39.4' })
    })

    it('/api/users/me injoignable → unreachable, version conservée', async () => {
      mockFetch
        .mockImplementationOnce(() => mockJsonResponse({ Version: '2.39.4' }))
        .mockImplementationOnce(() => mockNetworkError())
      const { checkPortainer } = await import('../../services/portainer')

      await expect(checkPortainer()).resolves.toMatchObject({ status: 'unreachable', version: '2.39.4' })
    })

    it('version inférieure au minimum → too_old', async () => {
      mockFetch
        .mockImplementationOnce(() => mockJsonResponse({ Version: '2.20.0' }))
        .mockImplementationOnce(() => mockJsonResponse({}))
      const { checkPortainer } = await import('../../services/portainer')

      await expect(checkPortainer()).resolves.toEqual({ status: 'too_old', version: '2.20.0' })
    })

    it('ne journalise rien et n\'appelle jamais process.exit, quel que soit le résultat', async () => {
      const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)
      mockFetch
        .mockImplementationOnce(() => mockNetworkError())
        .mockImplementationOnce(() => mockJsonResponse({ Version: '2.39.4' }))
        .mockImplementationOnce(() => mockJsonResponse({}, 401))
        .mockImplementationOnce(() => mockJsonResponse({ Version: '2.20.0' }))
        .mockImplementationOnce(() => mockJsonResponse({}))
      const { logger } = await import('../../logger')
      const { checkPortainer } = await import('../../services/portainer')

      await checkPortainer()
      await checkPortainer()
      await checkPortainer()

      expect(exitSpy).not.toHaveBeenCalled()
      for (const level of ['info', 'warn', 'error', 'fatal'] as const) {
        expect(logger[level]).not.toHaveBeenCalled()
      }
    })
  })
})
