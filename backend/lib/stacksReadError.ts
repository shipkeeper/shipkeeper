import { errorRef } from '../errors/catalog'

// La liste des conteneurs ou des stacks d'un environnement n'a pas pu être lue (Portainer injoignable,
// clé refusée, erreur HTTP). Avant 2026-11-08, ces échecs renvoyaient [] (conteneurs) ou toutes les
// stacks « non gérées » (API stacks) : un environnement illisible passait pour vide - sondage
// « success, 0 stack », notification « tout est à jour ». Une liste vide veut désormais dire « aucune
// stack », rien d'autre ; chaque appelant traite cette erreur explicitement. Levée par
// getStacksForEnvironment (portainer.ts) ; module à part pour rester réel dans les tests qui
// simulent portainer.ts.
export class StacksReadError extends Error {
  constructor(
    public readonly environmentId: number,
    public readonly reason: string
  ) {
    super(`Unable to read stacks of environment ${environmentId.toString()} from Portainer: ${reason} ${errorRef('E022')}`)
    this.name = 'StacksReadError'
  }
}
