// 409 du PUT de redéploiement : sur Portainer >= 2.41, un déploiement de la stack est déjà en cours dans
// Portainer (stack.Status = 3), et ce PUT n'a rien déployé. Distingué des autres échecs HTTP pour le suivi
// du hissage (conception B) ; message inchangé (PORTAINER_HTTP_ERROR_409) jusqu'à ce que son code d'erreur
// soit défini. Le corps de la réponse n'y est jamais attaché.
// Module à part pour rester réel dans les tests qui simulent portainer.ts.
export class StackDeployConflictError extends Error {
  constructor() {
    super('PORTAINER_HTTP_ERROR_409')
    this.name = 'StackDeployConflictError'
  }
}
