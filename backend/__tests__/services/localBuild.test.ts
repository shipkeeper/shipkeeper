import { describe, it, expect, vi } from 'vitest'

vi.mock('../../services/composeResolver', () => ({ getComposeServices: vi.fn() }))
vi.mock('../../services/registry', () => ({ getResolutionStatus: vi.fn() }))

import { pullIsAttempted } from '../../services/localBuild'

// Sémantique de pkg/compose/pull.go (Docker Compose v2.31.0 et v2.40.3), citée dans localBuild.ts.
describe('pullIsAttempted', () => {
  it.each([
    { image: null, pullPolicy: null, attempted: false, why: 'build-only, aucune image à tirer' },
    { image: 'app:1.0', pullPolicy: 'never', attempted: false, why: 'never' },
    { image: 'app:1.0', pullPolicy: 'build', attempted: false, why: 'build' },
    { image: 'app:1.0', pullPolicy: 'missing', attempted: false, why: 'missing, tag explicite non latest' },
    { image: 'app:1.0', pullPolicy: 'if_not_present', attempted: false, why: 'if_not_present normalisé en missing' },
    { image: 'registry.local:5000/team/app:1.0', pullPolicy: 'missing', attempted: false, why: 'port de registre, tag explicite' },
    { image: 'app:latest', pullPolicy: 'missing', attempted: true, why: 'missing, latest' },
    { image: 'app', pullPolicy: 'missing', attempted: true, why: 'missing, sans tag (= latest)' },
    { image: 'registry.local:5000/team/app', pullPolicy: 'missing', attempted: true, why: 'port de registre, sans tag' },
    { image: 'app:1.0@sha256:abc', pullPolicy: 'missing', attempted: true, why: 'référence par digest (v2.31.0 la tire)' },
    { image: 'app:1.0', pullPolicy: null, attempted: true, why: 'pull_policy absent' },
    { image: 'app:1.0', pullPolicy: 'always', attempted: true, why: 'always' },
    { image: 'app:1.0', pullPolicy: 'daily', attempted: true, why: 'refresh (daily)' },
    { image: 'app:1.0', pullPolicy: '${PULL}', attempted: true, why: 'valeur non interpolée' },
  ])('$why → pull tenté : $attempted', ({ image, pullPolicy, attempted }) => {
    expect(pullIsAttempted({ image, pullPolicy })).toBe(attempted)
  })
})
