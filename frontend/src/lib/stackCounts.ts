import type { Stack } from '../../../shared/types'

// Compteur « Mises à jour » du tableau de bord (stacks affichées) et nombre annoncé par l'indicateur
// de la Topbar (toute la flotte) : même calcul, chacun sur son périmètre. La règle elle-même vit
// côté backend (isHoistable, backend/services/stackView.ts).
export function countStacksToHoist(stacks: Stack[]): number {
  return stacks.filter(s => s.hoistable).length
}
