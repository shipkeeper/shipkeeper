import { useQuery } from '@tanstack/react-query'
import { apiFetch } from '../lib/api'

export interface About {
  version: string
}

function isAbout(body: unknown): body is About {
  return typeof body === 'object' && body !== null && typeof (body as { version?: unknown }).version === 'string'
}

// Route authentifiée (GET /api/about) : appelée seulement depuis les écrans montés après la connexion (sidebar, page
// Compte), jamais depuis la page de connexion. La version ne change pas sans redémarrage : lue une fois par session.
async function fetchAbout(): Promise<About> {
  const res = await apiFetch('/api/about')
  if (!res.ok) throw new Error('Failed to fetch about')
  const body: unknown = await res.json()
  if (!isAbout(body)) throw new Error('Invalid about response')
  return body
}

export function useAbout() {
  return useQuery<About>({
    queryKey: ['about'],
    queryFn: fetchAbout,
    staleTime: Infinity,
  })
}
