import { describe, it, expect, vi } from 'vitest'

// normalizeImageRef est une fonction d'analyse pure : aucun journal (voir le test « digest pur » ci-dessous).
vi.mock('../../logger', () => ({
  logger: { trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}))

import { logger } from '../../logger'
import {
  normalizeImageRef,
  cacheKeyFor,
  analyzeTag,
  compareDigests,
  extractSemverLatest,
} from '../../services/imageVersion'

describe('normalizeImageRef', () => {
  it('nginx:latest → repository library/nginx', () => {
    expect(normalizeImageRef('nginx:latest')).toEqual({
      repository: 'library/nginx',
      tag: 'latest',
      digest: null,
      isUntracked: false,
      isSingleWordLibraryPrefixed: true,
    })
  })

  it('myuser/myapp:1.0 → repository myuser/myapp', () => {
    expect(normalizeImageRef('myuser/myapp:1.0')).toEqual({
      repository: 'myuser/myapp',
      tag: '1.0',
      digest: null,
      isUntracked: false,
      isSingleWordLibraryPrefixed: false,
    })
  })

  it('image sans tag → tag latest implicite', () => {
    expect(normalizeImageRef('nginx')).toEqual({
      repository: 'library/nginx',
      tag: 'latest',
      digest: null,
      isUntracked: false,
      isSingleWordLibraryPrefixed: true,
    })
  })

  it('image avec digest → extrait le digest', () => {
    const ref = normalizeImageRef('nginx:1.25@sha256:abc123')
    expect(ref.digest).toBe('sha256:abc123')
    expect(ref.tag).toBe('1.25')
    expect(ref.repository).toBe('library/nginx')
  })

  it('image namespace tiers non modifié', () => {
    expect(normalizeImageRef('myorg/myapp')).toEqual({
      repository: 'myorg/myapp',
      tag: 'latest',
      digest: null,
      isUntracked: false,
      isSingleWordLibraryPrefixed: false,
    })
  })

  it('digest pur "sha256:<hash>" sans repo → isUntracked true, pas de préfixe library/', () => {
    const pureDigest = `sha256:${'a'.repeat(64)}`
    const ref = normalizeImageRef(pureDigest)
    expect(ref.isUntracked).toBe(true)
    expect(ref.repository).not.toContain('library/')
    expect(ref.isSingleWordLibraryPrefixed).toBe(false)
  })

  it('digest pur : analyse sans effet de bord, aucun journal (avant 1.0.2 : une ligne info à chaque appel)', () => {
    normalizeImageRef(`sha256:${'c'.repeat(64)}`)
    normalizeImageRef(`sha256:${'c'.repeat(64)}`)

    for (const level of ['trace', 'debug', 'info', 'warn', 'error', 'fatal'] as const) {
      expect(logger[level]).not.toHaveBeenCalled()
    }
  })

  it('image mono-mot locale (ex: demo-site-portal:latest) → isSingleWordLibraryPrefixed true', () => {
    const ref = normalizeImageRef('demo-site-portal:latest')
    expect(ref.repository).toBe('library/demo-site-portal')
    expect(ref.isSingleWordLibraryPrefixed).toBe(true)
  })

  it('nginx@sha256:<hash> → repo identifiable, PAS untracked (non-régression)', () => {
    const validDigest = `nginx@sha256:${'b'.repeat(64)}`
    const ref = normalizeImageRef(validDigest)
    expect(ref.isUntracked).toBe(false)
    expect(ref.repository).toBe('library/nginx')
    expect(ref.digest).toBe(`sha256:${'b'.repeat(64)}`)
    expect(ref.isSingleWordLibraryPrefixed).toBe(true)
  })

  it('myregistry.local/monapp:latest → traité normalement (non-régression registry custom)', () => {
    const ref = normalizeImageRef('myregistry.local/monapp:latest')
    expect(ref.isUntracked).toBe(false)
    expect(ref.repository).toBe('myregistry.local/monapp')
    expect(ref.tag).toBe('latest')
    expect(ref.isSingleWordLibraryPrefixed).toBe(false)
  })
})

describe('cacheKeyFor', () => {
  // Isolation : cacheKeyFor appelé directement sur des ParsedImageRef construits à la main
  // (pas via normalizeImageRef) - ne teste que le gabarit `${repository}:${tag}` lui-même,
  // indépendamment de toute logique de parsing.
  it('mono-mot avec préfixe library/ implicite déjà appliqué', () => {
    expect(
      cacheKeyFor({ repository: 'library/nginx', tag: 'latest', digest: null, isUntracked: false, isSingleWordLibraryPrefixed: true })
    ).toBe('library/nginx:latest')
  })

  it('référence multi-segment (namespace tiers)', () => {
    expect(
      cacheKeyFor({ repository: 'myorg/myapp', tag: '1.0', digest: null, isUntracked: false, isSingleWordLibraryPrefixed: false })
    ).toBe('myorg/myapp:1.0')
  })

  it('host explicite préservé tel quel (aucun retrait, aucune normalisation de casse)', () => {
    expect(
      cacheKeyFor({ repository: 'GHCR.IO/myorg/MyApp', tag: 'latest', digest: null, isUntracked: false, isSingleWordLibraryPrefixed: false })
    ).toBe('GHCR.IO/myorg/MyApp:latest')
  })

  it('tag par défaut latest transmis tel quel (pas de logique de défaut dans cacheKeyFor lui-même - déjà résolu par normalizeImageRef en amont)', () => {
    expect(
      cacheKeyFor({ repository: 'library/redis', tag: 'latest', digest: null, isUntracked: false, isSingleWordLibraryPrefixed: true })
    ).toBe('library/redis:latest')
  })

  // Non-régression : bout-en-bout via normalizeImageRef(raw) → cacheKeyFor(ref), comparé aux
  // valeurs déjà vérifiées correctes AVANT cette extraction - reprises telles quelles depuis
  // les assertions existantes de registry.test.ts (cacheKey/image_name littéraux déjà passés
  // contre le code de production avant remplacement des 7 sites), pas inventées pour ce test.
  // Preuve qu'aucun des 7 sites ne divergeait avant l'extraction, pas seulement que
  // cacheKeyFor est correct en isolation.
  it.each([
    // [image brute, cacheKey attendu, source de la valeur pré-extraction]
    ['nginx:latest', 'library/nginx:latest'],               // registry.test.ts:'appelle ociClient...'
    ['someuser/monimage:latest', 'someuser/monimage:latest'], // registry.test.ts:'image namespacée...'
    ['demo-site-portal:latest', 'library/demo-site-portal:latest'], // registry.test.ts: ambiguïté library/
    ['ghcr.io/myorg/myapp:latest', 'ghcr.io/myorg/myapp:latest'], // registry.test.ts:'succès → écrit remote_digest...'
    ['GHCR.IO/myorg/MyApp:latest', 'GHCR.IO/myorg/MyApp:latest'], // registry.test.ts: régression host casse mixte
    ['plexinc/pms-docker:latest', 'plexinc/pms-docker:latest'], // stacks.test.ts: cacheKey résolu via compose
  ] as const)('normalizeImageRef(%s) → cacheKeyFor(ref) === %s', (raw, expected) => {
    expect(cacheKeyFor(normalizeImageRef(raw))).toBe(expected)
  })
})

describe('analyzeTag', () => {
  it('"latest" → mode digest', () => {
    expect(analyzeTag('latest').mode).toBe('digest')
  })

  it('"stable" → mode digest', () => {
    expect(analyzeTag('stable').mode).toBe('digest')
  })

  it('"main" → mode digest', () => {
    expect(analyzeTag('main').mode).toBe('digest')
  })

  it('"edge" → mode digest', () => {
    expect(analyzeTag('edge').mode).toBe('digest')
  })

  it('"16" → semver, normalise en "16.0.0"', () => {
    const r = analyzeTag('16')
    expect(r.mode).toBe('semver')
    expect(r.normalized).toBe('16.0.0')
    expect(r.variant).toBeNull()
  })

  it('"v3.0" → semver, strip "v", normalise en "3.0.0"', () => {
    const r = analyzeTag('v3.0')
    expect(r.mode).toBe('semver')
    expect(r.normalized).toBe('3.0.0')
  })

  it('"20-alpine" → semver variant "alpine", normalise en "20.0.0"', () => {
    const r = analyzeTag('20-alpine')
    expect(r.mode).toBe('semver')
    expect(r.normalized).toBe('20.0.0')
    expect(r.variant).toBe('alpine')
  })

  it('"7.2-bookworm" → semver variant "bookworm", normalise en "7.2.0"', () => {
    const r = analyzeTag('7.2-bookworm')
    expect(r.mode).toBe('semver')
    expect(r.normalized).toBe('7.2.0')
    expect(r.variant).toBe('bookworm')
  })

  it('"7.2.4" → semver strict, inchangé', () => {
    const r = analyzeTag('7.2.4')
    expect(r.mode).toBe('semver')
    expect(r.normalized).toBe('7.2.4')
    expect(r.variant).toBeNull()
  })
})

describe('compareDigests', () => {
  it('digests identiques → false (pas de mise à jour)', () => {
    expect(compareDigests('sha256:abc', 'sha256:abc')).toBe(false)
  })

  it('digests différents → true (mise à jour)', () => {
    expect(compareDigests('sha256:abc', 'sha256:def')).toBe(true)
  })

  it('local null → false', () => {
    expect(compareDigests(null, 'sha256:abc')).toBe(false)
  })

  it('remote null → false', () => {
    expect(compareDigests('sha256:abc', null)).toBe(false)
  })

  it('les deux null → false', () => {
    expect(compareDigests(null, null)).toBe(false)
  })
})

describe('extractSemverLatest', () => {
  it('retourne la version max semver parmi les tags du même variant', () => {
    const tags = ['7.0.0', '7.2.4', '7.1.0', '7.3.0', '8.0.0']
    expect(extractSemverLatest(tags, '7.2.4')).toBe('8.0.0')
  })

  it('filtre par variant - ne mélange pas alpine et non-alpine', () => {
    const tags = ['20.0.0', '20.0.0-alpine', '21.0.0-alpine', '22.0.0']
    expect(extractSemverLatest(tags, '20-alpine')).toBe('21.0.0')
  })

  it('retourne null si currentTag est mode digest', () => {
    expect(extractSemverLatest(['1.0.0', '2.0.0'], 'latest')).toBeNull()
  })

  it('retourne null si aucun tag semver compatible', () => {
    expect(extractSemverLatest(['latest', 'stable'], '1.0.0')).toBeNull()
  })
})
