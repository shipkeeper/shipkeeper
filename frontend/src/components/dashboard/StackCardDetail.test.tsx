import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import '../../i18n'
import { StackCardDetail } from './StackCardDetail'
import { ToastContainer, useToastStore } from '../ui/Toast'
import type { ImageInfo } from '../../../../shared/types'
import { makeImageInfo } from '../../../../shared/imageInfo.fixture'

vi.mock('../../lib/api', () => ({
  apiFetch: vi.fn(),
}))

function makeImage(overrides: Partial<ImageInfo>): ImageInfo {
  return makeImageInfo(overrides)
}

function renderWithQueryClient(images: ImageInfo[]) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={queryClient}>
      <StackCardDetail images={images} environmentId={1} />
    </QueryClientProvider>
  )
}

function renderWithQueryClientAndToasts(images: ImageInfo[]) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={queryClient}>
      <StackCardDetail images={images} environmentId={1} />
      <ToastContainer />
    </QueryClientProvider>
  )
}

describe('StackCardDetail - échec de registre : badge Erreur et cause', () => {
  it('429, cooldown en cours → « Erreur » et l\'heure du prochain essai', () => {
    const future = new Date(Date.now() + 60 * 60 * 1000).toISOString()
    renderWithQueryClient([makeImage({ hasError: true, fetchError: 'rate-limited', rateLimitedUntil: future })])

    expect(screen.getByText('Erreur')).toBeInTheDocument()
    expect(screen.getByText(/limite de débit du registre atteinte - nouvel essai après/i)).toBeInTheDocument()
  })

  it('429, cooldown passé → « Erreur », nouvel essai en cours', () => {
    const past = new Date(Date.now() - 60 * 60 * 1000).toISOString()
    renderWithQueryClient([makeImage({ hasError: true, fetchError: 'rate-limited', rateLimitedUntil: past })])

    expect(screen.getByText('Erreur')).toBeInTheDocument()
    expect(screen.getByText(/nouvel essai en cours/i)).toBeInTheDocument()
  })

  it('échec réseau → « Erreur », nouvel essai au prochain sondage', () => {
    renderWithQueryClient([makeImage({ hasError: true, fetchError: 'failed' })])

    expect(screen.getByText(/nouvel essai au prochain sondage/i)).toBeInTheDocument()
  })

  it('refus déterministe du registre → « Erreur », cause affichée', () => {
    renderWithQueryClient([makeImage({ hasError: true, fetchError: 'registry' })])

    expect(screen.getByText(/accès refusé par le registre/i)).toBeInTheDocument()
  })

  it('relais Docker Hub sous limite de débit → « Vérifié via Docker Hub » puis l\'indication datée, les deux', () => {
    const lastValidDataAt = new Date(2026, 10, 8, 20, 55).toISOString()
    renderWithQueryClient([makeImage({ verifiedVia: 'dockerhub', fetchError: 'rate-limited', lastValidDataAt })])

    expect(screen.getByText('Vérifié via Docker Hub')).toBeInTheDocument()
    expect(screen.getByText('Limite de débit, données du 08/11 20:55')).toBeInTheDocument()
  })

  it('redirection refusée → « Erreur » avec « Redirection refusée par sécurité », jamais « Accès refusé »', () => {
    renderWithQueryClient([makeImage({ hasError: true, fetchError: 'redirect-refused' })])

    expect(screen.getByText('Erreur')).toBeInTheDocument()
    expect(screen.getByText(/^Redirection refusée par sécurité/)).toBeInTheDocument()
    expect(screen.queryByText(/accès refusé par le registre/i)).not.toBeInTheDocument()
  })

  // Revue V1 : « Erreur » passe devant tout dans le badge agrégé - un 429 avec une donnée valide
  // garde le statut calculé, la limite n'est qu'une indication datée.
  it('429 avec une donnée précédente valide → « Mise à jour » conservé, indication datée de la dernière donnée', () => {
    const lastValidDataAt = new Date(2026, 10, 7, 14, 2).toISOString()
    renderWithQueryClient([makeImage({ hasUpdate: true, fetchError: 'rate-limited', lastValidDataAt })])

    expect(screen.getByText('Mise à jour')).toBeInTheDocument()
    expect(screen.queryByText('Erreur')).not.toBeInTheDocument()
    expect(screen.getByText('Limite de débit, données du 07/11 14:02')).toBeInTheDocument()
  })

  it('429 avec une donnée valide non datée → « À jour » conservé, indication sans date', () => {
    renderWithQueryClient([makeImage({ fetchError: 'rate-limited' })])

    expect(screen.getByText('À jour')).toBeInTheDocument()
    expect(screen.getByText('Limite de débit, dernières données connues')).toBeInTheDocument()
  })

  // V1.7 : shipkeeper:test sur host-a - réponse du registre, pas une panne.
  it('image absente du registre ou privée → « Non surveillée » avec l\'indication, pas « Erreur »', () => {
    renderWithQueryClient([makeImage({ isUntracked: true, remoteDigest: null, untrackedReason: 'absent' })])

    expect(screen.getByText('Non surveillée')).toBeInTheDocument()
    expect(screen.getByText('Absente du registre ou image privée')).toBeInTheDocument()
    expect(screen.queryByText('Erreur')).not.toBeInTheDocument()
  })

  it('registre injoignable avec une donnée précédente valide → « Mise à jour » conservé, indication datée', () => {
    const lastValidDataAt = new Date(2026, 10, 7, 14, 2).toISOString()
    renderWithQueryClient([makeImage({ hasUpdate: true, fetchError: 'failed', lastValidDataAt })])

    expect(screen.getByText('Mise à jour')).toBeInTheDocument()
    expect(screen.queryByText('Erreur')).not.toBeInTheDocument()
    expect(screen.getByText('Registre injoignable, données du 07/11 14:02')).toBeInTheDocument()
  })

  // readur-local:built, shipkeeper:test, demo-site-portal : même « Non surveillée », raison différente.
  it.each([
    { title: 'confirmée locale', img: { untrackedReason: 'local' as const }, note: 'Image construite localement', other: 'Absente du registre ou image privée' },
    { title: 'absente du registre ou privée', img: { untrackedReason: 'absent' as const }, note: 'Absente du registre ou image privée', other: 'Image construite localement' },
    { title: 'd\'une stack hors Portainer', img: { untrackedReason: 'unmanaged' as const }, note: 'Stack hors Portainer', other: 'Absente du registre ou image privée' },
  ])('image $title → « Non surveillée » avec sa seule mention', ({ img, note, other }) => {
    renderWithQueryClient([makeImage({ isUntracked: true, remoteDigest: null, ...img })])

    expect(screen.getByText('Non surveillée')).toBeInTheDocument()
    expect(screen.getByText(note)).toBeInTheDocument()
    expect(screen.queryByText(other)).not.toBeInTheDocument()
  })

  it('aucun échec → aucune cause, même avec un rateLimitedUntil résiduel', () => {
    renderWithQueryClient([makeImage({ rateLimitedUntil: new Date(Date.now() + 60_000).toISOString() })])

    expect(screen.getByText('À jour')).toBeInTheDocument()
    expect(screen.queryByText(/limite de débit/i)).not.toBeInTheDocument()
  })
})

describe('StackCardDetail - priorité des badges (error > anchor-lost > local-unresolved > anchor-check > update-available > up-to-date > untracked)', () => {
  it('shows the anchor-check badge instead of up-to-date/update-available when cacheStale is true', () => {
    renderWithQueryClient([makeImage({ cacheStale: true, hasUpdate: true })])

    expect(screen.getByText("Contrôle d'ancrage")).toBeInTheDocument()
    expect(screen.queryByText('À jour')).not.toBeInTheDocument()
    expect(screen.queryByText('Mise à jour')).not.toBeInTheDocument()
  })

  it('shows the local-unresolved badge instead of anchor-check when localDigestUnresolved is true', () => {
    renderWithQueryClient([makeImage({ localDigestUnresolved: true, cacheStale: true, hasUpdate: true })])

    expect(screen.getByText('Local indisponible')).toBeInTheDocument()
    expect(screen.queryByText("Contrôle d'ancrage")).not.toBeInTheDocument()
  })

  it('shows the anchor-lost badge instead of local-unresolved when staleRetryExhausted is also true', () => {
    renderWithQueryClient([makeImage({ localDigestUnresolved: true, staleRetryExhausted: true })])

    expect(screen.getByText('Ancre perdue')).toBeInTheDocument()
    expect(screen.queryByText('Local indisponible')).not.toBeInTheDocument()
  })

  it('does not show the recheck button for local-unresolved', () => {
    renderWithQueryClient([makeImage({ localDigestUnresolved: true })])

    expect(screen.getByText('Local indisponible')).toBeInTheDocument()
    expect(screen.queryByText('Revérifier maintenant')).not.toBeInTheDocument()
  })

  it('shows the anchor-lost badge instead of anchor-check when staleRetryExhausted is true', () => {
    renderWithQueryClient([makeImage({ cacheStale: true, staleRetryExhausted: true, hasUpdate: true })])

    expect(screen.getByText('Ancre perdue')).toBeInTheDocument()
    expect(screen.queryByText("Contrôle d'ancrage")).not.toBeInTheDocument()
  })

  it('shows the error badge above anchor-lost and everything else when hasError is true', () => {
    renderWithQueryClient([
      makeImage({ hasError: true, cacheStale: true, staleRetryExhausted: true, hasUpdate: true }),
    ])

    expect(screen.getByText('Erreur')).toBeInTheDocument()
    expect(screen.queryByText('Ancre perdue')).not.toBeInTheDocument()
  })

  it('shows error even when a different image in the same list is only cacheStale (per-row badges, independent per image)', () => {
    renderWithQueryClient([
      makeImage({ name: 'a', cacheKey: 'a', hasError: true }),
      makeImage({ name: 'b', cacheKey: 'b', cacheStale: true }),
    ])

    expect(screen.getByText('Erreur')).toBeInTheDocument()
    expect(screen.getByText("Contrôle d'ancrage")).toBeInTheDocument()
  })

  it('renders anchor-lost and anchor-check side by side on the same stack - one badge does not mask the other', () => {
    renderWithQueryClient([
      makeImage({ name: 'web', cacheKey: 'web', cacheStale: true, staleRetryExhausted: true }),
      makeImage({ name: 'db', cacheKey: 'db', cacheStale: true, staleRetryExhausted: false }),
    ])

    expect(screen.getByText('Ancre perdue')).toBeInTheDocument()
    expect(screen.getByText("Contrôle d'ancrage")).toBeInTheDocument()
    // Both rows must show their own "Revérifier maintenant" button, independently of each other.
    expect(screen.getAllByText('Revérifier maintenant')).toHaveLength(2)
  })

  it('untracked image that is also cacheStale shows anchor-check, not untracked', () => {
    renderWithQueryClient([makeImage({ isUntracked: true, cacheStale: true })])

    expect(screen.getByText("Contrôle d'ancrage")).toBeInTheDocument()
    expect(screen.queryByText('Non surveillée')).not.toBeInTheDocument()
  })
})

describe('StackCardDetail - bouton "Revérifier maintenant"', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useToastStore.setState({ toasts: [] })
  })

  it('shows the recheck button for anchor-check and anchor-lost, not for other statuses', () => {
    renderWithQueryClient([
      makeImage({ name: 'checking', cacheKey: 'checking', cacheStale: true }),
      makeImage({ name: 'lost', cacheKey: 'lost', cacheStale: true, staleRetryExhausted: true }),
      makeImage({ name: 'ok', cacheKey: 'ok' }),
    ])

    const buttons = screen.getAllByText('Revérifier maintenant')
    expect(buttons).toHaveLength(2)
  })

  it('clicking recheck calls POST /api/images/recheck with the cache key and environmentId', async () => {
    const { apiFetch } = await import('../../lib/api')
    const mockApiFetch = apiFetch as ReturnType<typeof vi.fn>
    mockApiFetch.mockResolvedValue({ ok: true, status: 200, json: () => Promise.resolve({ status: 'done' }) })

    renderWithQueryClient([makeImage({ cacheKey: 'library/nginx:latest', cacheStale: true })])

    fireEvent.click(screen.getByText('Revérifier maintenant'))

    await waitFor(() => {
      expect(mockApiFetch).toHaveBeenCalledWith(
        '/api/images/recheck',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ imageName: 'library/nginx:latest', environmentId: 1 }),
        })
      )
    })
  })

  it('affiche un toast info (pas un échec silencieux) quand un recheck est déjà en cours (409)', async () => {
    const { apiFetch } = await import('../../lib/api')
    const mockApiFetch = apiFetch as ReturnType<typeof vi.fn>
    mockApiFetch.mockResolvedValue({ ok: false, status: 409, json: () => Promise.resolve({ error: 'RECHECK_IN_PROGRESS' }) })

    renderWithQueryClientAndToasts([makeImage({ cacheKey: 'library/nginx:latest', cacheStale: true })])

    fireEvent.click(screen.getByText('Revérifier maintenant'))

    await waitFor(() => {
      expect(screen.getByText('Une vérification est déjà en cours pour cette image')).toBeInTheDocument()
    })
  })

  it('affiche un toast erreur (pas un échec silencieux) sur un échec générique de la revérification', async () => {
    const { apiFetch } = await import('../../lib/api')
    const mockApiFetch = apiFetch as ReturnType<typeof vi.fn>
    mockApiFetch.mockResolvedValue({ ok: false, status: 500, json: () => Promise.resolve({ error: 'Internal error' }) })

    renderWithQueryClientAndToasts([makeImage({ cacheKey: 'library/nginx:latest', cacheStale: true })])

    fireEvent.click(screen.getByText('Revérifier maintenant'))

    await waitFor(() => {
      expect(screen.getByText('Échec de la revérification - réessayez dans quelques instants')).toBeInTheDocument()
    })
  })
})

describe('StackCardDetail - wrap instead of clip on long image names', () => {
  it('image name wraps with break-words, not truncate', () => {
    const longName = 'registry.example.com/some/very/long/namespace/image-name:v1.2.3-a-long-tag'
    renderWithQueryClient([makeImage({ name: longName, cacheKey: longName })])

    const imageName = screen.getByText(longName)
    expect(imageName).toHaveClass('wrap-break-word')
    expect(imageName).not.toHaveClass('truncate')
  })
})

describe('StackCardDetail - résumés LLM retirés de l\'interface (T11)', () => {
  it('un résumé déjà stocké n\'est jamais affiché, ni son bouton', () => {
    renderWithQueryClient([makeImage({ llmSummary: 'Résumé inventé par un ancien modèle' })])

    expect(screen.queryByText('Résumé inventé par un ancien modèle')).not.toBeInTheDocument()
    expect(screen.queryByText('Résumé IA')).not.toBeInTheDocument()
    expect(screen.queryByText('AI')).not.toBeInTheDocument()
  })
})
