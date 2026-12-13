import { describe, it, expect } from 'vitest'
import { spawnSync } from 'node:child_process'
import path from 'node:path'

const ENTRYPOINT = path.resolve(__dirname, '../../docker-entrypoint.sh')

function runEntrypoint(env: Record<string, string>) {
  return spawnSync('sh', [ENTRYPOINT, 'true'], {
    env: { PATH: process.env.PATH ?? '', ...env },
    encoding: 'utf-8',
  })
}

describe('docker-entrypoint.sh - validation PUID/PGID', () => {
  it('rejette PUID non-numérique', () => {
    const result = runEntrypoint({ PUID: 'abc' })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('[FATAL] PUID must be a positive integer')
  })

  it('rejette PGID non-numérique', () => {
    const result = runEntrypoint({ PGID: 'abc' })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('[FATAL] PGID must be a positive integer')
  })

  it('rejette PUID négatif', () => {
    const result = runEntrypoint({ PUID: '-5' })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('[FATAL] PUID must be a positive integer')
  })

  it('rejette PGID négatif', () => {
    const result = runEntrypoint({ PGID: '-5' })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('[FATAL] PGID must be a positive integer')
  })

  it('rejette PUID=0 (root) avec un message explicite', () => {
    const result = runEntrypoint({ PUID: '0' })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain(
      '[FATAL] PUID cannot be 0 (root) - ShipKeeper refuses to run as root intentionally.'
    )
  })

  it('rejette PGID=0 (root) avec un message explicite', () => {
    const result = runEntrypoint({ PGID: '0' })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain(
      '[FATAL] PGID cannot be 0 (root) - ShipKeeper refuses to run as root intentionally.'
    )
  })
})
