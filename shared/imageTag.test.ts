import { describe, it, expect } from 'vitest'
import { isDigestPinnedRef, isMovingTag, isPinnedTag } from './imageTag'

describe('isMovingTag : tags qui avancent sous le même nom (V1, T5)', () => {
  it.each(['latest', 'stable', 'release', 'main', 'master', 'edge', 'lts', 'nightly', 'LATEST', 'Stable'])('%s → mobile', tag => {
    expect(isMovingTag(tag)).toBe(true)
    expect(isPinnedTag(tag)).toBe(false)
  })

  it.each(['16', 'v3', '3', 'V3', '16-alpine', 'v3-slim', '16-alpine3.20', '24-bookworm-slim', '128'])('majeure seule %s → mobile', tag => {
    expect(isMovingTag(tag)).toBe(true)
  })

  it.each([
    '7.2.4', 'v3.3.5', '2026.11.1', '16.4', '16.4-alpine', 'v1.2', '20261101', '2026', 'sha-abc1234', 'pr-17503',
    'dev', 'current', 'beta', 'alpine', '16-', '-alpine', '16-1', 'v', '', '1.0.0-rc1',
  ])('%s → épinglé (tout tag non reconnu)', tag => {
    expect(isMovingTag(tag)).toBe(false)
    expect(isPinnedTag(tag)).toBe(true)
  })
})

describe('isDigestPinnedRef : référence épinglée par digest', () => {
  const D = `sha256:${'a'.repeat(64)}`

  it.each([`nginx@${D}`, `nginx:1.27@${D}`, `ghcr.io/acme/app@${D}`, `registry.lan:5000/team/app:2@${D}`])('%s → épinglée', ref => {
    expect(isDigestPinnedRef(ref)).toBe(true)
  })

  it.each([
    // Digest pur : conteneur dont le tag a avancé (Docker remplace alors la référence par l'ID), pas un épinglage.
    D,
    'nginx:1.27', 'ghcr.io/acme/app:latest', 'registry.lan:5000/team/app', 'nginx@sha256:court', '',
  ])('%s → non épinglée', ref => {
    expect(isDigestPinnedRef(ref)).toBe(false)
  })
})
