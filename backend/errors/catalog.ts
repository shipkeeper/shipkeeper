import { PORTAINER_MIN_COMPATIBLE_VERSION } from '../services/portainerCompatibility'

export type ErrorSeverity = 'fatal' | 'warning'

export const ERROR_CATALOG = {
  E001: { cause: 'Portainer injoignable', solution: "Vérifier PORTAINER_URL et l'accès réseau. ShipKeeper reste démarré en mode dégradé (hissage désactivé) et revérifie automatiquement", severity: 'warning' },
  E002: { cause: 'Portainer auth échouée (401 clé refusée, ou 403 clé reconnue sans les droits nécessaires)', solution: "Régénérer la clé API dans Portainer (pour un 403 : vérifier les droits de l'utilisateur de la clé), mettre à jour PORTAINER_API_KEY puis redéployer ShipKeeper. En attendant, le hissage est désactivé", severity: 'warning' },
  E003: { cause: `Portainer version trop ancienne (inférieure à ${PORTAINER_MIN_COMPATIBLE_VERSION}, seuil intégré à ShipKeeper)`, solution: `Mettre à jour Portainer vers ${PORTAINER_MIN_COMPATIBLE_VERSION} ou plus. En attendant, le hissage est désactivé (POST de redéploiement refusé en 409), les sondages restent permis`, severity: 'warning' },
  E004: { cause: 'SHIPKEEPER_STACK_NAME absent', solution: 'Renseigner dans .env ou docker-compose', severity: 'fatal' },
  E005: { cause: 'EXCLUDED_STACKS absent', solution: 'Renseigner dans .env ou docker-compose', severity: 'fatal' },
  E006: { cause: 'AUTH_SECRET absent ou trop court (64 caractères minimum)', solution: 'Générer avec openssl rand -hex 32 (64 caractères)', severity: 'fatal' },
  E007: { cause: 'Placeholder CHANGE_ME détecté', solution: 'Remplacer toutes les valeurs CHANGE_ME dans .env', severity: 'fatal' },
  E008: { cause: 'Migration échouée', solution: 'Restaurer le dernier backup (data/backups/), consulter les logs pour la cause exacte', severity: 'fatal' },
  E009: { cause: 'Portainer a terminé le déploiement, mais un conteneur à mettre à jour ne tourne pas sur la nouvelle image dans le délai de vérification (DEPLOY_TIMEOUT_SECONDS)', solution: "Résultat inconnu, pas un succès : vérifier la stack dans Portainer. Les images concernées sont marquées périmées et revérifiées en arrière-plan. Augmenter DEPLOY_TIMEOUT_SECONDS si les conteneurs mettent longtemps à démarrer", severity: 'warning' },
  E010: { cause: 'LLM injoignable', solution: 'Vérifier LLM_URL / LLM_API_KEY / LLM_PLATFORM', severity: 'warning' },
  E011: { cause: 'ntfy injoignable ou envoi refusé', solution: 'Vérifier NTFY_URL / NTFY_TOPIC, et NTFY_TOKEN (droit d\'écriture sur le topic) si le serveur exige une authentification', severity: 'warning' },
  E012: { cause: 'Docker Hub rate limit (429)', solution: "Configurer DOCKERHUB_USERNAME + DOCKERHUB_TOKEN. Avec un digest déjà connu, le statut calculé reste affiché avec l'indication de la limite ; sinon l'image s'affiche en erreur. Nouvelle tentative automatique après le délai d'attente : Retry-After s'il est envoyé (borné à [1 min ; 6 h]), sinon la fenêtre w= de ratelimit-limit (bornée à [1 h ; 6 h]), sinon 6 h", severity: 'warning' },
  E013: { cause: 'Erreur non gérée au démarrage', solution: 'Consulter les logs serveur pour la stack trace complète', severity: 'fatal' },
  E014: { cause: 'Rate limit sur un registre OCI (GHCR/GCR/Quay)', solution: "Aucune configuration de credentials disponible pour ces registres en lecture anonyme. Avec un digest déjà connu, le statut calculé reste affiché avec l'indication de la limite ; sinon l'image s'affiche en erreur. Nouvelle tentative automatique après Retry-After s'il est envoyé (borné à [1 min ; 6 h]), sinon une heure plus tard", severity: 'warning' },
  E015: { cause: 'AUTH_PROXY_SECRET absent ou placeholder alors que AUTH_PROXY_ENABLED=true', solution: 'Générer avec openssl rand -hex 32 et renseigner AUTH_PROXY_SECRET dans .env ou docker-compose', severity: 'fatal' },
  E016: { cause: 'Entrée invalide dans AUTH_PROXY_TRUSTED_IPS', solution: 'Corriger la liste : chaque entrée doit être un CIDR valide (ex. 127.0.0.1/32, 172.16.0.0/12), y compris pour une IP unique (/32 en IPv4, /128 en IPv6)', severity: 'fatal' },
  E017: { cause: 'SHIPKEEPER_STACK_NAME présent dans EXCLUDED_STACKS', solution: 'Retirer SHIPKEEPER_STACK_NAME de EXCLUDED_STACKS - ShipKeeper gère sa propre stack via un mécanisme dédié (voir section 6, auto-update)', severity: 'fatal' },
  E018: { cause: "Lecture de l'état de la stack impossible avant redéploiement (Portainer injoignable, erreur HTTP ou réponse inattendue)", solution: "Hissage annulé, rien n'a été envoyé à Portainer. Vérifier l'accès à Portainer puis relancer le hissage", severity: 'warning' },
  E019: { cause: 'Stack déployée depuis Git', solution: "Hissage annulé, rien n'a été envoyé à Portainer : un redéploiement par fichier détacherait la stack de son dépôt Git. Redéployer cette stack depuis Portainer", severity: 'warning' },
  E020: { cause: 'Stack exclue (EXCLUDED_STACKS)', solution: "Hissage refusé, rien n'a été envoyé à Portainer. Mettre cette stack à jour manuellement sur le host", severity: 'warning' },
  E021: { cause: 'Image construite localement (build: ou image absente de tout registre) : le hissage échouerait au téléchargement', solution: "Hissage refusé, rien n'a été envoyé à Portainer. Ajouter pull_policy: build au service, ou redéployer la stack depuis Portainer", severity: 'warning' },
  E022: { cause: "Liste des conteneurs ou des stacks d'un environnement illisible dans Portainer (injoignable, clé refusée, erreur HTTP)", solution: "L'environnement est signalé non sondé (sondage en erreur, notification), le tableau de bord affiche l'erreur, aucun hissage ne part. Vérifier l'accès à Portainer et l'état de l'environnement", severity: 'warning' },
  E023: { cause: "Le registre a répondu par une redirection (3xx) à une demande de jeton ou de manifeste : redirection refusée par sécurité, jamais suivie (identifiants ou jeton pourraient partir vers une autre adresse)", solution: "Image affichée « Erreur » (« Redirection refusée par sécurité »), revérifiée au sondage suivant. Vérifier l'hôte du registre écrit dans l'image ; aucun des registres suivis (Docker Hub, GHCR, GCR, Quay) ne redirige ces requêtes", severity: 'warning' },
  E024: { cause: "Portainer a signalé l'échec du déploiement (réponse 500 au redéploiement jusqu'à 2.40, Status 4 à partir de 2.41)", solution: "Hissage en échec. Le détail de l'erreur compose se lit dans Portainer : ShipKeeper ne lit pas ce message, qui peut citer des valeurs de variables. Corriger la cause puis relancer le hissage", severity: 'warning' },
  E025: { cause: 'Un déploiement de la stack est déjà en cours dans Portainer (réponse 409, Portainer 2.41 et plus)', solution: "Hissage refusé, rien n'a été déployé par ShipKeeper. Relancer le hissage une fois le déploiement en cours terminé", severity: 'warning' },
  E027: { cause: "Résultat du hissage impossible à prouver : réponse de Portainer perdue sans preuve ensuite, déploiement resté en cours dans Portainer jusqu'à l'échéance, autre déploiement de la stack passé entre-temps, ou Portainer injoignable pendant le suivi", solution: "Résultat inconnu, ni succès ni échec : vérifier l'état de la stack dans Portainer, puis lancer un sondage", severity: 'warning' },
  E028: { cause: 'Après le déploiement, un conteneur mis à jour est arrêté ou redémarre en boucle', solution: "Hissage en échec : consulter les journaux du conteneur dans Portainer. Limite connue : un redémarrage en boucle très rapide peut passer inaperçu, ShipKeeper n'inspectant aucun conteneur (sécurité)", severity: 'warning' },
  E029: { cause: "Hissage sans objet : aucune image de la stack n'a de mise à jour à appliquer (vue du tableau de bord recalculée par le serveur à la demande)", solution: "Hissage refusé, rien n'a été envoyé à Portainer. Le tableau de bord affichait un état périmé : il est relu. Lancer un sondage si une mise à jour est attendue", severity: 'warning' },
} as const satisfies Record<string, { cause: string; solution: string; severity: ErrorSeverity }>

export type ErrorCode = keyof typeof ERROR_CATALOG

export function errorRef(code: ErrorCode): string {
  return `(see docs/errors.md#${code.toLowerCase()})`
}

// Code du catalogue cité par un message de ShipKeeper (errorRef), null s'il n'en cite aucun connu.
export function errorCodeIn(message: string): ErrorCode | null {
  const match = /\(see docs\/errors\.md#(e\d{3})\)/.exec(message)
  const code = match?.[1]?.toUpperCase()
  return code !== undefined && isErrorCode(code) ? code : null
}

function isErrorCode(value: string): value is ErrorCode {
  return Object.hasOwn(ERROR_CATALOG, value)
}
