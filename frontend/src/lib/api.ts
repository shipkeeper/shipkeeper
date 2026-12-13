import { useAuthStore } from '../stores/auth'

export async function apiFetch(input: string, init?: RequestInit): Promise<Response> {
  const res = await fetch(input, { ...init, credentials: 'include' })

  if (res.status !== 401) return res

  const refreshRes = await fetch('/api/auth/refresh', {
    method: 'POST',
    credentials: 'include',
  })

  if (refreshRes.ok) {
    return fetch(input, { ...init, credentials: 'include' })
  }

  await fetch('/api/auth/logout', { method: 'POST', credentials: 'include' }).catch(() => {})
  useAuthStore.getState().clearAuth()
  window.location.replace('/login')
  return res
}
