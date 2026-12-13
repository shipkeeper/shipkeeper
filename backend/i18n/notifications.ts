// Textes des notifications ntfy, dans la langue DEFAULT_LANGUAGE (pas de i18next côté
// backend : un dictionnaire typé suffit, et toute clé manquante dans une langue échoue au
// typecheck). Lexique maritime repris de la spécification interne §8.

export type NotificationLanguage = 'fr' | 'en'

export interface NotificationTexts {
  scanTitle: string
  scanSummary: (stacksToHoist: number, images: number) => string
  notScannedWarning: (count: number) => string
  environmentScanned: (name: string, stacksToHoist: number, images: number, errors: number) => string
  environmentOffline: (name: string) => string
  environmentUnreachable: (name: string) => string
  deploySuccessTitle: string
  deploySuccess: (stackName: string) => string
  deployFailureTitle: string
  deployFailure: (stackName: string) => string
  // Résultat du hissage impossible à prouver (unknown, E009 ou E027) : ni succès, ni échec.
  deployUnknownTitle: string
  deployUnknown: (stackName: string) => string
  // Hissage interrompu par un redémarrage de ShipKeeper avant l'envoi du PUT : rien n'a été modifié.
  deployInterruptedTitle: string
  deployInterrupted: (stackName: string) => string
  scanFailedTitle: string
  scanFailedUnreachable: string
  scanFailedAuth: string
  scanFailedHttp: (status: number) => string
}

// On hisse des stacks : nombre identique au compteur « Mises à jour » du tableau de bord, suivi
// du nombre d'images à mettre à jour qu'elles contiennent (les lignes visibles en les dépliant).
function frToHoist(stacks: number, images: number): string {
  return stacks === 0
    ? 'aucune stack à hisser'
    : `${stacks.toString()} stack(s) à hisser (${images.toString()} image(s))`
}

function enToHoist(stacks: number, images: number): string {
  return stacks === 0
    ? 'no stack to hoist'
    : `${stacks.toString()} stack(s) to hoist (${images.toString()} image(s))`
}

export const NOTIFICATION_TEXTS: Record<NotificationLanguage, NotificationTexts> = {
  fr: {
    scanTitle: 'ShipKeeper - Sondage terminé',
    scanSummary: (stacks, images) => `Sondage terminé : ${frToHoist(stacks, images)}`,
    notScannedWarning: n => `Attention : ${n.toString()} environnement(s) non sondé(s)`,
    environmentScanned: (name, stacks, images, errors) =>
      `• ${name} : ${frToHoist(stacks, images)}` +
      (errors > 0 ? `, ${errors.toString()} erreur(s) de vérification` : ''),
    environmentOffline: name => `• ${name} : hors ligne - non sondé`,
    environmentUnreachable: name => `• ${name} : stacks inaccessibles - non sondé`,
    deploySuccessTitle: 'ShipKeeper - Stack ancrée',
    deploySuccess: stack => `Stack ${stack} ancrée`,
    deployFailureTitle: 'ShipKeeper - Échec du déploiement',
    deployFailure: stack => `Échec du déploiement de ${stack}`,
    deployUnknownTitle: 'ShipKeeper - Résultat du hissage inconnu',
    deployUnknown: stack => `Résultat du hissage de ${stack} inconnu : vérifier la stack dans Portainer`,
    deployInterruptedTitle: 'ShipKeeper - Hissage interrompu',
    deployInterrupted: stack => `Hissage de ${stack} interrompu avant l'envoi : rien n'a été modifié`,
    scanFailedTitle: 'ShipKeeper - Sondage échoué',
    scanFailedUnreachable: 'Sondage échoué : Portainer injoignable, aucun environnement sondé',
    scanFailedAuth: 'Sondage échoué : Portainer a refusé la clé API (E002), aucun environnement sondé',
    scanFailedHttp: status => `Sondage échoué : Portainer a répondu une erreur HTTP ${status.toString()}, aucun environnement sondé`,
  },
  en: {
    scanTitle: 'ShipKeeper - Scout complete',
    scanSummary: (stacks, images) => `Scout complete: ${enToHoist(stacks, images)}`,
    notScannedWarning: n => `Warning: ${n.toString()} environment(s) not scouted`,
    environmentScanned: (name, stacks, images, errors) =>
      `• ${name}: ${enToHoist(stacks, images)}` +
      (errors > 0 ? `, ${errors.toString()} check error(s)` : ''),
    environmentOffline: name => `• ${name}: offline - not scouted`,
    environmentUnreachable: name => `• ${name}: stacks unreachable - not scouted`,
    deploySuccessTitle: 'ShipKeeper - Stack anchored',
    deploySuccess: stack => `Stack ${stack} anchored`,
    deployFailureTitle: 'ShipKeeper - Deployment failed',
    deployFailure: stack => `Deployment failed for ${stack}`,
    deployUnknownTitle: 'ShipKeeper - Hoist result unknown',
    deployUnknown: stack => `Hoist result of ${stack} unknown: check the stack in Portainer`,
    deployInterruptedTitle: 'ShipKeeper - Hoist interrupted',
    deployInterrupted: stack => `Hoisting ${stack} interrupted before sending: nothing was changed`,
    scanFailedTitle: 'ShipKeeper - Scout failed',
    scanFailedUnreachable: 'Scout failed: Portainer unreachable, no environment scouted',
    scanFailedAuth: 'Scout failed: Portainer rejected the API key (E002), no environment scouted',
    scanFailedHttp: status => `Scout failed: Portainer returned HTTP ${status.toString()}, no environment scouted`,
  },
}
