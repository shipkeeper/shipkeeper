import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import type { User, AdminSession, Role } from '../../../shared/types'
import { apiFetch } from '../lib/api'

async function fetchUsers(): Promise<User[]> {
  const res = await apiFetch('/api/admin/users')
  if (!res.ok) throw new Error('Failed to fetch users')
  return res.json() as Promise<User[]>
}

async function fetchSessions(): Promise<AdminSession[]> {
  const res = await apiFetch('/api/admin/sessions')
  if (!res.ok) throw new Error('Failed to fetch sessions')
  return res.json() as Promise<AdminSession[]>
}

async function createUser(body: { username: string; password: string; role: Role }): Promise<User> {
  const res = await apiFetch('/api/admin/users', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (res.status === 409) throw new Error('USERNAME_EXISTS')
  if (!res.ok) throw new Error('Failed to create user')
  return res.json() as Promise<User>
}

async function deleteUser(id: string): Promise<void> {
  const res = await apiFetch(`/api/admin/users/${id}`, { method: 'DELETE' })
  if (!res.ok) throw new Error('Failed to delete user')
}

async function revokeSession(id: string): Promise<void> {
  const res = await apiFetch(`/api/admin/sessions/${id}`, { method: 'DELETE' })
  if (!res.ok) throw new Error('Failed to revoke session')
}

async function updateUser(id: string, body: { role?: Role; password?: string }): Promise<User> {
  const res = await apiFetch(`/api/admin/users/${id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!res.ok) throw new Error('Failed to update user')
  return res.json() as Promise<User>
}

export function useUsers() {
  return useQuery<User[]>({ queryKey: ['admin-users'], queryFn: fetchUsers })
}

export function useSessions() {
  return useQuery<AdminSession[]>({ queryKey: ['admin-sessions'], queryFn: fetchSessions })
}

export function useCreateUser() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: createUser,
    onSuccess: () => { void queryClient.invalidateQueries({ queryKey: ['admin-users'] }) },
  })
}

export function useDeleteUser() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: deleteUser,
    onSuccess: () => { void queryClient.invalidateQueries({ queryKey: ['admin-users'] }) },
  })
}

export function useUpdateUser() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ id, ...body }: { id: string; role?: Role; password?: string }) => updateUser(id, body),
    onSuccess: () => { void queryClient.invalidateQueries({ queryKey: ['admin-users'] }) },
  })
}

export function useRevokeSession() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: revokeSession,
    onSuccess: () => { void queryClient.invalidateQueries({ queryKey: ['admin-sessions'] }) },
  })
}
