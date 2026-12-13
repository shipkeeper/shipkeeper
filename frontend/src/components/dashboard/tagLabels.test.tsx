import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import i18n from '../../i18n'
import { StackCard } from './StackCard'
import { StackCardDetail } from './StackCardDetail'
import type { ImageInfo, Stack } from '../../../../shared/types'
import { makeImageInfo } from '../../../../shared/imageInfo.fixture'
import { imageStatus, computeStatus } from '../../../../shared/statusPriority'

// Libellés honnêtes (V1, T5) : « Tag inchangé » n'est pas un statut. Même couleur, même priorité, mêmes
// compteurs que « À jour » ; seul le texte change, avec une infobulle.

vi.mock('../../lib/api', () => ({ apiFetch: vi.fn() }))
vi.mock('../../hooks/useJobStatus', () => ({ useJobStatus: vi.fn(() => ({ data: undefined, isError: false, refetch: vi.fn() })) }))

function client() {
  return new QueryClient({ defaultOptions: { queries: { retry: false } } })
}

function renderDetail(images: ImageInfo[]) {
  return render(<QueryClientProvider client={client()}><StackCardDetail images={images} environmentId={1} /></QueryClientProvider>)
}

function renderCard(stack: Stack) {
  return render(<QueryClientProvider client={client()}><StackCard stack={stack} canDeploy={true} /></QueryClientProvider>)
}

function img(tag: string, overrides: Partial<ImageInfo> = {}): ImageInfo {
  return makeImageInfo({ name: `redis:${tag}`, cacheKey: `library/redis:${tag}`, currentTag: tag, ...overrides })
}

function stackOf(images: ImageInfo[]): Stack {
  return {
    id: 1, name: 'cache', environmentId: 1, environmentName: 'Prod', status: computeStatus(images), images,
    isShipKeeper: false, isExcluded: false, isManaged: true, gitManaged: false, hoistable: false, hoistBlocker: null, checkedAt: null,
  }
}

describe('T5 - libellé d\'une image à jour selon son tag', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('fr')
  })

  it.each(['latest', 'stable', 'release', '16', '16-alpine', 'v3'])('tag mobile %s → « À jour », sans infobulle', tag => {
    renderDetail([img(tag)])

    const badge = screen.getByText('À jour')
    expect(badge.closest('[title]')).toBeNull()
    expect(screen.queryByText('Tag inchangé')).toBeNull()
  })

  it.each(['7.2.4', 'v3.3.5', '2026.11.1', 'sha-abc1234', 'pr-17503', 'alpine'])('tag épinglé %s → « Tag inchangé », infobulle, couleur de « À jour »', tag => {
    renderDetail([img(tag)])

    const badge = screen.getByText('Tag inchangé').closest('span[title]')
    expect(badge).not.toBeNull()
    expect(badge?.getAttribute('title')).toBe('Une version plus récente peut exister')
    expect(badge?.className).toContain('bg-badge-ok')
    expect(screen.queryByText('À jour')).toBeNull()
  })

  it('tag épinglé avec une mise à jour du même tag → « Mise à jour », inchangé', () => {
    renderDetail([img('7.2.4', { remoteDigest: 'sha256:new', hasUpdate: true })])

    expect(screen.getByText('Mise à jour')).toBeInTheDocument()
    expect(screen.queryByText('Tag inchangé')).toBeNull()
  })

  it('anglais : « Tag unchanged » et « A newer version may exist »', async () => {
    await i18n.changeLanguage('en')
    renderDetail([img('7.2.4')])

    expect(screen.getByText('Tag unchanged').closest('span[title]')?.getAttribute('title')).toBe('A newer version may exist')
  })

  it('ce n\'est pas un statut : imageStatus reste up-to-date', () => {
    expect(imageStatus(img('7.2.4'))).toBe('up-to-date')
    expect(computeStatus([img('7.2.4'), img('latest')])).toBe('up-to-date')
  })
})

describe('T5 - libellé de la carte', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('fr')
  })

  function header(): HTMLElement {
    const title = screen.getByRole('heading', { name: 'cache' })
    const row = title.closest('div')?.parentElement
    if (!row) throw new Error('en-tête introuvable')
    return row
  }

  it('au moins une image surveillée épinglée → « Tag inchangé » sur la carte', () => {
    renderCard(stackOf([img('latest'), img('7.2.4', { name: 'postgres:17.2', cacheKey: 'library/postgres:17.2' })]))

    expect(within(header()).getByText('Tag inchangé')).toBeInTheDocument()
  })

  it('image épinglée mais non surveillée seulement → « À jour »', () => {
    renderCard(stackOf([img('latest'), img('7.2.4', { name: 'me/tool:7.2.4', isUntracked: true, remoteDigest: null, untrackedReason: 'local' })]))

    expect(within(header()).getByText('À jour')).toBeInTheDocument()
  })

  it('carte en mise à jour avec une image épinglée → « Mise à jour »', () => {
    renderCard(stackOf([img('latest', { remoteDigest: 'sha256:new', hasUpdate: true }), img('7.2.4', { name: 'postgres:7.2.4' })]))

    expect(within(header()).getByText('Mise à jour')).toBeInTheDocument()
  })
})

describe('T5 - image épinglée par digest', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('fr')
  })

  it('« Non surveillée », raison « Épinglée par digest »', () => {
    renderDetail([makeImageInfo({ name: `redis@sha256:${'a'.repeat(64)}`, isUntracked: true, remoteDigest: null, untrackedReason: 'digest-pinned' })])

    expect(screen.getByText('Non surveillée')).toBeInTheDocument()
    expect(screen.getByText('Épinglée par digest')).toBeInTheDocument()
  })

  it('anglais : « Pinned by digest »', async () => {
    await i18n.changeLanguage('en')
    renderDetail([makeImageInfo({ isUntracked: true, remoteDigest: null, untrackedReason: 'digest-pinned' })])

    expect(screen.getByText('Pinned by digest')).toBeInTheDocument()
  })
})
