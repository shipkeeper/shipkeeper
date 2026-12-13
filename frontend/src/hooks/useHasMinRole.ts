import { useAuthStore } from '../stores/auth'
import { hasMinRole } from '../lib/roles'
import type { Role } from '../../../shared/types'

export function useHasMinRole(minRole: Role): boolean {
  const role = useAuthStore(s => s.user?.role)
  return hasMinRole(role, minRole)
}
