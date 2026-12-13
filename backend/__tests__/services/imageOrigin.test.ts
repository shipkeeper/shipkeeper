import { describe, it, expect } from 'vitest'
import { resolveRegistryHost, classifyImageOrigin, isResolvableOrigin } from '../../services/imageOrigin'

describe('resolveRegistryHost', () => {
  it('image mono-mot sans slash → pas de hostname (Docker Hub implicite)', () => {
    expect(resolveRegistryHost('nginx:latest')).toBeNull()
  })

  it('image namespacée sans dot (myorg/myimage) → pas de hostname (Docker Hub implicite)', () => {
    expect(resolveRegistryHost('myorg/myimage:latest')).toBeNull()
  })

  it('ghcr.io/foo/bar:latest → hostname "ghcr.io"', () => {
    expect(resolveRegistryHost('ghcr.io/foo/bar:latest')).toBe('ghcr.io')
  })

  it('gcr.io/foo/bar → hostname "gcr.io"', () => {
    expect(resolveRegistryHost('gcr.io/foo/bar')).toBe('gcr.io')
  })

  it('quay.io/foo/bar → hostname "quay.io"', () => {
    expect(resolveRegistryHost('quay.io/foo/bar')).toBe('quay.io')
  })

  it('docker.io/library/nginx:latest → hostname "docker.io" (explicite)', () => {
    expect(resolveRegistryHost('docker.io/library/nginx:latest')).toBe('docker.io')
  })

  it('self-hosted.example.com/foo → hostname "self-hosted.example.com"', () => {
    expect(resolveRegistryHost('self-hosted.example.com/foo')).toBe('self-hosted.example.com')
  })

  it('localhost/foo → hostname "localhost" (sans dot ni port)', () => {
    expect(resolveRegistryHost('localhost/foo')).toBe('localhost')
  })

  it('registre privé avec port explicite → hostname inclut le port', () => {
    expect(resolveRegistryHost('myregistry.example.com:5000/foo/bar:v1')).toBe('myregistry.example.com:5000')
  })

  it('digest pur "sha256:<hash>" sans repository → pas de hostname (aucun slash)', () => {
    expect(resolveRegistryHost('sha256:' + 'a'.repeat(64))).toBeNull()
  })

  it('référence avec digest explicite (@sha256:...) → digest ignoré pour la détection du host', () => {
    expect(resolveRegistryHost('ghcr.io/foo/bar@sha256:' + 'b'.repeat(64))).toBe('ghcr.io')
  })
})

describe('classifyImageOrigin', () => {
  it('nginx:latest (Docker Hub implicite) → kind dockerhub, hostname null', () => {
    expect(classifyImageOrigin('nginx:latest')).toEqual({ kind: 'dockerhub', hostname: null })
  })

  it('myorg/myimage:latest (Docker Hub namespacé implicite) → kind dockerhub, hostname null', () => {
    expect(classifyImageOrigin('myorg/myimage:latest')).toEqual({ kind: 'dockerhub', hostname: null })
  })

  it('docker.io/library/nginx:latest (Docker Hub explicite) → kind dockerhub, PAS untracked (non-régression)', () => {
    expect(classifyImageOrigin('docker.io/library/nginx:latest')).toEqual({
      kind: 'dockerhub',
      hostname: 'docker.io',
    })
  })

  it('ghcr.io/foo/bar:latest → kind ghcr', () => {
    expect(classifyImageOrigin('ghcr.io/foo/bar:latest')).toEqual({ kind: 'ghcr', hostname: 'ghcr.io' })
  })

  it('gcr.io/foo/bar → kind gcr', () => {
    expect(classifyImageOrigin('gcr.io/foo/bar')).toEqual({ kind: 'gcr', hostname: 'gcr.io' })
  })

  it('quay.io/foo/bar → kind quay', () => {
    expect(classifyImageOrigin('quay.io/foo/bar')).toEqual({ kind: 'quay', hostname: 'quay.io' })
  })

  it('digest pur → kind local, hostname null', () => {
    const pureDigest = 'sha256:' + 'c'.repeat(64)
    expect(classifyImageOrigin(pureDigest)).toEqual({ kind: 'local', hostname: null })
  })

  it('hostname explicite non reconnu (self-hosted.example.com) → kind oci-generic (Partie B, pas untracked)', () => {
    expect(classifyImageOrigin('self-hosted.example.com/foo')).toEqual({
      kind: 'oci-generic',
      hostname: 'self-hosted.example.com',
    })
  })

  it('oci-generic est resolvable (isResolvableOrigin) - sinon getRemoteDigest ne tenterait jamais la résolution', () => {
    expect(isResolvableOrigin('oci-generic')).toBe(true)
  })

  it('GHCR.IO/foo/bar (casse majuscule) → kind ghcr, pas untracked', () => {
    expect(classifyImageOrigin('GHCR.IO/foo/bar:latest')).toEqual({ kind: 'ghcr', hostname: 'GHCR.IO' })
  })

  it('Gcr.Io/foo/bar (casse mixte) → kind gcr, pas untracked', () => {
    expect(classifyImageOrigin('Gcr.Io/foo/bar')).toEqual({ kind: 'gcr', hostname: 'Gcr.Io' })
  })

  it('QUAY.io/foo/bar (casse majuscule partielle) → kind quay, pas untracked', () => {
    expect(classifyImageOrigin('QUAY.io/foo/bar')).toEqual({ kind: 'quay', hostname: 'QUAY.io' })
  })
})
