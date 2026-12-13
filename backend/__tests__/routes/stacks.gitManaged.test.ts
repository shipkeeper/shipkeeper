import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import request from 'supertest'
import express from 'express'
import { createTestServer, type TestServer } from '../helpers/testServer'
import { logger } from '../../logger'

// Test de non-fuite de bout en bout : contrairement à stacks.test.ts, services/portainer.ts et
// services/stackView.ts sont les vrais. Seule la réponse HTTP de Portainer est simulée, avec des
// valeurs témoins dans GitConfig, AutoUpdate et Env, recherchées ensuite dans tout ce qui sort.
// Blocage 'local-build' : couvert de bout en bout par imageClassification.integration.test.ts -
// ici, aucun service local.
vi.mock('../../services/localBuild', () => ({
  findLocalBuildService: vi.fn().mockResolvedValue(null),
}))

vi.mock('../../config/env', () => ({
  env: {
    PORTAINER_URL: 'http://portainer.test',
    SHIPKEEPER_STACK_NAME: 'shipkeeper',
    excludedStacks: ['excludedapp'],
  },
}))

vi.mock('../../logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn(), debug: vi.fn() },
}))

vi.mock('../../services/registry', () => ({
  getRemoteDigest: vi.fn().mockResolvedValue({ digest: 'sha256:remote', fetchFailed: false }),
}))

vi.mock('../../services/composeResolver', () => ({
  resolveEffectiveImageRef: vi.fn(async (image: string) => {
    const { normalizeImageRef } = await import('../../services/imageVersion')
    return { image, ref: normalizeImageRef(image), resolutionAttempted: false, resolved: false }
  }),
}))

vi.mock('../../services/deployQueue', () => ({
  getActiveDeployStackIds: vi.fn().mockResolvedValue(new Set()),
}))

vi.mock('../../db/client', () => {
  const chain = {
    select: () => chain,
    where: () => chain,
    executeTakeFirst: () => Promise.resolve(undefined),
  }
  return {
    db: { selectFrom: () => chain },
    getPreference: vi.fn().mockResolvedValue(null),
  }
})

process.env['PORTAINER_API_KEY'] = 'test-secret-key-12345'

const SENTINELS = [
  'https://git.test/secret-org/secret-repo.git',
  'refs/heads/secret-branch',
  'secret-compose-path.yml',
  'secret-git-user',
  'secret-git-password',
  'secret-git-token',
  'secret-webhook-id',
  'secret-env-value',
]

const gitStack = {
  Id: 7,
  Name: 'gitapp',
  EndpointId: 1,
  Status: 1,
  Env: [{ name: 'DB_PASSWORD', value: 'secret-env-value' }],
  GitConfig: {
    URL: 'https://git.test/secret-org/secret-repo.git',
    ReferenceName: 'refs/heads/secret-branch',
    ConfigFilePath: 'secret-compose-path.yml',
    Authentication: { Username: 'secret-git-user', Password: 'secret-git-password', GitCredentialID: 3 },
    TLSSkipVerify: false,
    ConfigHash: 'secret-git-token',
  },
  AutoUpdate: { Interval: '5m', Webhook: 'secret-webhook-id' },
}

const fileStack = { Id: 8, Name: 'fileapp', EndpointId: 1, Status: 1, Env: [], GitConfig: null, AutoUpdate: null }

function container(project: string) {
  return {
    Names: [`/${project}_web_1`],
    Image: 'nginx:latest',
    ImageID: 'sha256:local',
    State: 'running',
    Labels: { 'com.docker.compose.project': project, 'com.docker.compose.service': 'web' },
    ImageManifestDescriptor: { digest: 'sha256:local' },
  }
}

function portainerResponse(url: string): unknown {
  if (url.includes('/docker/containers/json')) return [container('gitapp'), container('fileapp'), container('excludedapp')]
  if (url.includes('/api/stacks')) return [gitStack, fileStack, { ...fileStack, Id: 9, Name: 'excludedapp' }]
  if (url.includes('/docker/info')) return { Architecture: 'x86_64', OSType: 'linux' }
  throw new Error(`Appel Portainer inattendu : ${url}`)
}

describe('GET /api/stacks : stack déployée depuis Git', () => {
  let testServer: TestServer
  const mockFetch = vi.fn()

  beforeEach(async () => {
    vi.clearAllMocks()
    mockFetch.mockImplementation((url: string) =>
      Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(portainerResponse(url)) } as Response)
    )
    vi.stubGlobal('fetch', mockFetch)

    const { stacksRouter } = await import('../../routes/stacks')
    const app = express()
    app.use('/api', stacksRouter)
    testServer = await createTestServer(app)
  })

  afterEach(async () => {
    await testServer.close()
    vi.unstubAllGlobals()
  })

  it('expose le booléen gitManaged, vrai pour la stack Git et faux pour les autres', async () => {
    const res = await request(testServer.server).get('/api/stacks?environmentId=1')

    expect(res.status).toBe(200)
    const body = res.body as { name: string; gitManaged: unknown }[]
    expect(body.find(s => s.name === 'gitapp')?.gitManaged).toBe(true)
    expect(body.find(s => s.name === 'fileapp')?.gitManaged).toBe(false)
  })

  it('hoistable : stack Git avec mise à jour → non, stack exclue → non, stack normale → oui', async () => {
    const res = await request(testServer.server).get('/api/stacks?environmentId=1')

    const body = res.body as { name: string; status: string; hoistable: unknown }[]
    expect(body.map(s => s.status)).toEqual(['update-available', 'update-available', 'update-available'])
    expect(body.find(s => s.name === 'gitapp')?.hoistable).toBe(false)
    expect(body.find(s => s.name === 'excludedapp')?.hoistable).toBe(false)
    expect(body.find(s => s.name === 'fileapp')?.hoistable).toBe(true)
  })

  it('hoistBlocker : motif structurel exposé, null pour la stack hissable', async () => {
    const res = await request(testServer.server).get('/api/stacks?environmentId=1')

    const body = res.body as { name: string; hoistBlocker: unknown }[]
    expect(body.find(s => s.name === 'gitapp')?.hoistBlocker).toBe('git-managed')
    expect(body.find(s => s.name === 'excludedapp')?.hoistBlocker).toBe('excluded')
    expect(body.find(s => s.name === 'fileapp')?.hoistBlocker).toBeNull()
  })

  it("ne laisse fuiter aucune donnée de GitConfig, d'AutoUpdate ni d'Env dans la réponse", async () => {
    const res = await request(testServer.server).get('/api/stacks?environmentId=1')
    const raw = JSON.stringify(res.body)

    expect(res.status).toBe(200)
    for (const sentinel of SENTINELS) expect(raw).not.toContain(sentinel)
    for (const field of ['GitConfig', 'AutoUpdate', 'Env', 'Authentication']) {
      expect(raw).not.toContain(`"${field}"`)
    }
  })

  it('ne laisse fuiter aucune de ces données dans les logs', async () => {
    await request(testServer.server).get('/api/stacks?environmentId=1')

    const logged = JSON.stringify([
      vi.mocked(logger.info).mock.calls,
      vi.mocked(logger.warn).mock.calls,
      vi.mocked(logger.error).mock.calls,
    ])
    for (const sentinel of SENTINELS) expect(logged).not.toContain(sentinel)
  })

  it('lit gitManaged dans la liste des stacks, sans appel par stack', async () => {
    await request(testServer.server).get('/api/stacks?environmentId=1')

    const urls = mockFetch.mock.calls.map(([url]) => String(url))
    expect(urls.filter(url => /\/api\/stacks\/\d+/.test(url))).toEqual([])
    expect(urls.filter(url => url.includes('/api/stacks?filters='))).toHaveLength(1)
  })
})
