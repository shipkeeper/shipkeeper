import { describe, it, expect, vi, beforeEach } from 'vitest'

// Référence de retour arrière (T4) : le vrai portainer.ts, fetch simulé. Le canari est placé partout où une
// variable peut se trouver dans une réponse d'inspection (Config.Env, ContainerConfig.Env) : il ne doit atteindre
// ni un journal, ni le résultat, et aucune autre lecture que l'inspection de l'image ne doit partir.
vi.mock('../../config/env', () => ({
  env: { PORTAINER_URL: 'http://portainer.test' },
}))

vi.mock('../../logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn(), debug: vi.fn() },
}))

const { mockFetch } = vi.hoisted(() => ({ mockFetch: vi.fn() }))
vi.stubGlobal('fetch', mockFetch)

const CANARY = 'CANARY_ENV_VALUE_7f3a91'
const DIGEST_OLD = `sha256:${'a'.repeat(64)}`
const MANIFEST_OLD = `sha256:${'b'.repeat(64)}`
const OTHER = `sha256:${'c'.repeat(64)}`

function inspection(repoDigests: string[] | undefined): Promise<Response> {
  const body = {
    Id: 'sha256:img',
    RepoTags: ['ghcr.io/acme/app:latest'],
    ...(repoDigests === undefined ? {} : { RepoDigests: repoDigests }),
    Config: { Env: [`SECRET=${CANARY}`], Labels: { note: CANARY } },
    ContainerConfig: { Env: [`SECRET=${CANARY}`] },
  }
  return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) } as Response)
}

function allLogs(logger: Record<string, { mock: { calls: unknown[][] } }>): string {
  return JSON.stringify(['info', 'warn', 'error', 'fatal', 'debug'].map(level => logger[level]?.mock.calls ?? []))
}

describe('previousImageReference (pure)', () => {
  it('RepoDigests du même dépôt : depot@sha256 tel que Docker le donne', async () => {
    const { previousImageReference } = await import('../../services/rollbackReference')
    expect(previousImageReference('ghcr.io/acme/app', [`ghcr.io/acme/app@${DIGEST_OLD}`], MANIFEST_OLD))
      .toEqual({ previousImage: `ghcr.io/acme/app@${DIGEST_OLD}`, source: 'repo-digests' })
  })

  it('Docker Hub : nginx, library/nginx et docker.io/library/nginx désignent le même dépôt', async () => {
    const { previousImageReference } = await import('../../services/rollbackReference')
    expect(previousImageReference('nginx', [`docker.io/library/nginx@${DIGEST_OLD}`], null).previousImage)
      .toBe(`docker.io/library/nginx@${DIGEST_OLD}`)
    expect(previousImageReference('library/nginx', [`nginx@${DIGEST_OLD}`], null).previousImage)
      .toBe(`nginx@${DIGEST_OLD}`)
    expect(previousImageReference('docker.io/acme/tool', [`acme/tool@${DIGEST_OLD}`], null).previousImage)
      .toBe(`acme/tool@${DIGEST_OLD}`)
  })

  it('RepoDigests d\'un autre dépôt seulement : jamais repris, repli sur le descripteur du manifeste', async () => {
    const { previousImageReference } = await import('../../services/rollbackReference')
    expect(previousImageReference('ghcr.io/acme/app', [`ghcr.io/acme/other@${OTHER}`, `acme/app@${OTHER}`], MANIFEST_OLD))
      .toEqual({ previousImage: `ghcr.io/acme/app@${MANIFEST_OLD}`, source: 'manifest-descriptor' })
  })

  it('registre avec port : le port n\'est pas pris pour un tag', async () => {
    const { previousImageReference } = await import('../../services/rollbackReference')
    expect(previousImageReference('registry.lan:5000/team/app', [`registry.lan:5000/team/app@${DIGEST_OLD}`], null).previousImage)
      .toBe(`registry.lan:5000/team/app@${DIGEST_OLD}`)
  })

  it('aucun RepoDigests (lecture en échec ou image construite sur place) : repli sur le descripteur', async () => {
    const { previousImageReference } = await import('../../services/rollbackReference')
    expect(previousImageReference('ghcr.io/acme/app', null, MANIFEST_OLD))
      .toEqual({ previousImage: `ghcr.io/acme/app@${MANIFEST_OLD}`, source: 'manifest-descriptor' })
    expect(previousImageReference('ghcr.io/acme/app', [], MANIFEST_OLD).source).toBe('manifest-descriptor')
  })

  it('ni RepoDigests ni descripteur (hôte overlay2, image non adressable) : null', async () => {
    const { previousImageReference } = await import('../../services/rollbackReference')
    expect(previousImageReference('ghcr.io/acme/app', [], null)).toEqual({ previousImage: null, source: null })
  })

  it('dépôt inconnu (image orpheline non résolue) : null, même avec des RepoDigests', async () => {
    const { previousImageReference } = await import('../../services/rollbackReference')
    expect(previousImageReference(null, [`ghcr.io/acme/app@${DIGEST_OLD}`], MANIFEST_OLD)).toEqual({ previousImage: null, source: null })
  })

  it('entrée ou descripteur mal formé : ignoré', async () => {
    const { previousImageReference } = await import('../../services/rollbackReference')
    expect(previousImageReference('ghcr.io/acme/app', ['ghcr.io/acme/app@sha256:short', 'ghcr.io/acme/app'], 'sha256:nope'))
      .toEqual({ previousImage: null, source: null })
  })
})

describe('repositoryOf', () => {
  it('retire le tag et le digest, garde le port du registre', async () => {
    const { repositoryOf } = await import('../../services/rollbackReference')
    expect(repositoryOf('nginx:1.27')).toBe('nginx')
    expect(repositoryOf('ghcr.io/acme/app:latest')).toBe('ghcr.io/acme/app')
    expect(repositoryOf(`ghcr.io/acme/app:1.2@${DIGEST_OLD}`)).toBe('ghcr.io/acme/app')
    expect(repositoryOf('registry.lan:5000/team/app')).toBe('registry.lan:5000/team/app')
    expect(repositoryOf(DIGEST_OLD)).toBeNull()
    expect(repositoryOf('')).toBeNull()
  })
})

describe('logRollbackReferences (vrai portainer.ts, fetch simulé)', () => {
  const ctx = { jobId: 'job-1', stackName: 'app', environmentId: 3 }
  const target = {
    service: 'web', image: 'ghcr.io/acme/app:latest', repository: 'ghcr.io/acme/app',
    imageId: 'sha256:img-old', manifestDigest: MANIFEST_OLD,
  }

  beforeEach(() => {
    vi.clearAllMocks()
    mockFetch.mockReset()
  })

  it('journalise en info stackName, service, image et previousImage ; seule l\'inspection de l\'image est lue ; canari absent', async () => {
    mockFetch.mockImplementation(() => inspection([`ghcr.io/acme/app@${DIGEST_OLD}`]))
    const { logger } = await import('../../logger')
    const { logRollbackReferences } = await import('../../services/rollbackReference')

    await logRollbackReferences(ctx, [target])

    expect(mockFetch).toHaveBeenCalledTimes(1)
    const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('http://portainer.test/api/endpoints/3/docker/images/sha256%3Aimg-old/json')
    expect(init.method ?? 'GET').toBe('GET')
    expect(init.signal).toBeInstanceOf(AbortSignal)
    expect(vi.mocked(logger.info)).toHaveBeenCalledWith(
      { jobId: 'job-1', stackName: 'app', service: 'web', image: 'ghcr.io/acme/app:latest', previousImage: `ghcr.io/acme/app@${DIGEST_OLD}`, source: 'repo-digests' },
      'Rollback reference before hoist',
    )
    expect(vi.mocked(logger.warn)).not.toHaveBeenCalled()
    expect(allLogs(logger as never)).not.toContain(CANARY)
  })

  it('inspection en échec (réseau, 500, 401) : ne lève jamais, repli sur le descripteur, canari absent', async () => {
    const { logger } = await import('../../logger')
    const { logRollbackReferences } = await import('../../services/rollbackReference')
    for (const failure of [
      () => Promise.reject(new Error('connect ECONNREFUSED')),
      () => Promise.resolve({ ok: false, status: 500, text: () => Promise.resolve(`{"message":"${CANARY}"}`), headers: new Headers() } as Response),
      () => Promise.resolve({ ok: false, status: 401, text: () => Promise.resolve(''), headers: new Headers() } as Response),
    ]) {
      vi.clearAllMocks()
      mockFetch.mockReset()
      mockFetch.mockImplementation(failure)

      await expect(logRollbackReferences(ctx, [target])).resolves.toBeUndefined()

      expect(vi.mocked(logger.info)).toHaveBeenCalledWith(
        expect.objectContaining({ service: 'web', previousImage: `ghcr.io/acme/app@${MANIFEST_OLD}`, source: 'manifest-descriptor' }),
        'Rollback reference before hoist',
      )
      expect(allLogs(logger as never)).not.toContain(CANARY)
    }
  })

  it('JSON invalide citant une variable : ne lève pas, canari absent', async () => {
    mockFetch.mockImplementation(() => Promise.resolve({
      ok: true, status: 200, json: () => Promise.reject(new SyntaxError(`Unexpected token in "Env":["SECRET=${CANARY}"`)),
    } as Response))
    const { logger } = await import('../../logger')
    const { logRollbackReferences } = await import('../../services/rollbackReference')

    await expect(logRollbackReferences(ctx, [target])).resolves.toBeUndefined()
    expect(allLogs(logger as never)).not.toContain(CANARY)
  })

  it('image non adressable (overlay2, aucun RepoDigests du dépôt) : previousImage null en info, plus un avertissement', async () => {
    mockFetch.mockImplementation(() => inspection([]))
    const { logger } = await import('../../logger')
    const { logRollbackReferences } = await import('../../services/rollbackReference')

    await logRollbackReferences(ctx, [{ ...target, manifestDigest: null }])

    expect(vi.mocked(logger.info)).toHaveBeenCalledWith(
      { jobId: 'job-1', stackName: 'app', service: 'web', image: 'ghcr.io/acme/app:latest', previousImage: null, source: null },
      'Rollback reference before hoist',
    )
    expect(vi.mocked(logger.warn)).toHaveBeenCalledWith(
      { jobId: 'job-1', stackName: 'app', service: 'web', image: 'ghcr.io/acme/app:latest' },
      'No re-pullable reference for the image before hoist - manual rollback will need the previous tag',
    )
  })

  it('plusieurs services : une ligne chacun, inspections en parallèle', async () => {
    mockFetch.mockImplementation((url: string) => inspection(url.includes('img-b') ? [`nginx@${OTHER}`] : [`ghcr.io/acme/app@${DIGEST_OLD}`]))
    const { logger } = await import('../../logger')
    const { logRollbackReferences } = await import('../../services/rollbackReference')

    await logRollbackReferences(ctx, [target, { service: 'proxy', image: 'nginx:1.27', repository: 'nginx', imageId: 'sha256:img-b', manifestDigest: null }])

    const lines = vi.mocked(logger.info).mock.calls.filter(c => c[1] === 'Rollback reference before hoist').map(c => c[0] as Record<string, unknown>)
    expect(lines.map(l => [l.service, l.previousImage])).toEqual([
      ['web', `ghcr.io/acme/app@${DIGEST_OLD}`],
      ['proxy', `nginx@${OTHER}`],
    ])
  })

  it('aucune cible : aucun appel', async () => {
    const { logRollbackReferences } = await import('../../services/rollbackReference')
    await logRollbackReferences(ctx, [])
    expect(mockFetch).not.toHaveBeenCalled()
  })
})
