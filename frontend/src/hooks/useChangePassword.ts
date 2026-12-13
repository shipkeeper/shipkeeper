import { useMutation } from '@tanstack/react-query'
import { apiFetch } from '../lib/api'

async function changePassword(body: { currentPassword: string; newPassword: string }): Promise<void> {
  const res = await apiFetch('/api/auth/password', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (res.status === 401) throw new Error('INVALID_CURRENT_PASSWORD')
  if (!res.ok) throw new Error('Failed to change password')
}

export function useChangePassword() {
  return useMutation({ mutationFn: changePassword })
}
