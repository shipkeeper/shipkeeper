import { env } from '../config/env'

// Une seule lecture de EXCLUDED_STACKS, pour la vue tableau de bord et pour les gardes de hissage.
// Déjà analysé dans config/env.ts (comparaison sensible à la casse, raison donnée là-bas).
export function isExcludedStack(stackName: string): boolean {
  return env.excludedStacks.includes(stackName)
}
