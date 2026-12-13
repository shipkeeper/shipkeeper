import type { Role } from '../../../shared/types'

export const ROLE_LEVELS: Record<Role, number> = { viewer: 1, operator: 5, admin: 9 }

export function hasMinRole(userRole: Role | undefined, minRole: Role): boolean {
  if (!userRole) return false
  return ROLE_LEVELS[userRole] >= ROLE_LEVELS[minRole]
}
