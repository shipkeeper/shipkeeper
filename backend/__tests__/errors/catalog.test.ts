import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'
import { renderErrorCatalogMarkdown } from '../../errors/render'

describe('ERROR_CATALOG freshness', () => {
  it('docs/errors.md matches the catalog - regenerate with npm run docs:errors if this fails', () => {
    const onDisk = readFileSync(join(__dirname, '../../../docs/errors.md'), 'utf-8')
    expect(onDisk).toBe(renderErrorCatalogMarkdown())
  })
})

describe('errorCodeIn', () => {
  it('rend le code cité par errorRef dans un message de ShipKeeper', async () => {
    const { errorCodeIn, errorRef } = await import('../../errors/catalog')
    expect(errorCodeIn(`Stack 3 is deployed from Git - nothing was sent ${errorRef('E019')}`)).toBe('E019')
  })

  it.each(['PORTAINER_HTTP_ERROR_500', 'see docs/errors.md#e018', '(see docs/errors.md#e999)', ''])('aucun code connu cité (%s) → null', async message => {
    const { errorCodeIn } = await import('../../errors/catalog')
    expect(errorCodeIn(message)).toBeNull()
  })
})
