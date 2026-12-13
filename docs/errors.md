<!-- Généré automatiquement depuis backend/errors/catalog.ts - ne pas éditer directement. Régénérer avec npm run docs:errors -->

# Catalogue des erreurs

## Erreurs fatales (démarrage bloqué)

### <a id="e004"></a>`E004` - SHIPKEEPER_STACK_NAME absent

**Solution :** Renseigner dans .env ou docker-compose

### <a id="e005"></a>`E005` - EXCLUDED_STACKS absent

**Solution :** Renseigner dans .env ou docker-compose

### <a id="e006"></a>`E006` - AUTH_SECRET absent ou trop court (64 caractères minimum)

**Solution :** Générer avec openssl rand -hex 32 (64 caractères)

### <a id="e007"></a>`E007` - Placeholder CHANGE_ME détecté

**Solution :** Remplacer toutes les valeurs CHANGE_ME dans .env

### <a id="e008"></a>`E008` - Migration échouée

**Solution :** Restaurer le dernier backup (data/backups/), consulter les logs pour la cause exacte

### <a id="e013"></a>`E013` - Erreur non gérée au démarrage

**Solution :** Consulter les logs serveur pour la stack trace complète

### <a id="e015"></a>`E015` - AUTH_PROXY_SECRET absent ou placeholder alors que AUTH_PROXY_ENABLED=true

**Solution :** Générer avec openssl rand -hex 32 et renseigner AUTH_PROXY_SECRET dans .env ou docker-compose

### <a id="e016"></a>`E016` - Entrée invalide dans AUTH_PROXY_TRUSTED_IPS

**Solution :** Corriger la liste : chaque entrée doit être un CIDR valide (ex. 127.0.0.1/32, 172.16.0.0/12), y compris pour une IP unique (/32 en IPv4, /128 en IPv6)

### <a id="e017"></a>`E017` - SHIPKEEPER_STACK_NAME présent dans EXCLUDED_STACKS

**Solution :** Retirer SHIPKEEPER_STACK_NAME de EXCLUDED_STACKS - ShipKeeper gère sa propre stack via un mécanisme dédié (voir section 6, auto-update)

## Avertissements opérationnels (service dégradé, ShipKeeper continue)

### <a id="e001"></a>`E001` - Portainer injoignable

**Solution :** Vérifier PORTAINER_URL et l'accès réseau. ShipKeeper reste démarré en mode dégradé (hissage désactivé) et revérifie automatiquement

### <a id="e002"></a>`E002` - Portainer auth échouée (401 clé refusée, ou 403 clé reconnue sans les droits nécessaires)

**Solution :** Régénérer la clé API dans Portainer (pour un 403 : vérifier les droits de l'utilisateur de la clé), mettre à jour PORTAINER_API_KEY puis redéployer ShipKeeper. En attendant, le hissage est désactivé

### <a id="e003"></a>`E003` - Portainer version trop ancienne (inférieure à 2.27.0, seuil intégré à ShipKeeper)

**Solution :** Mettre à jour Portainer vers 2.27.0 ou plus. En attendant, le hissage est désactivé (POST de redéploiement refusé en 409), les sondages restent permis

### <a id="e009"></a>`E009` - Portainer a terminé le déploiement, mais un conteneur à mettre à jour ne tourne pas sur la nouvelle image dans le délai de vérification (DEPLOY_TIMEOUT_SECONDS)

**Solution :** Résultat inconnu, pas un succès : vérifier la stack dans Portainer. Les images concernées sont marquées périmées et revérifiées en arrière-plan. Augmenter DEPLOY_TIMEOUT_SECONDS si les conteneurs mettent longtemps à démarrer

### <a id="e010"></a>`E010` - LLM injoignable

**Solution :** Vérifier LLM_URL / LLM_API_KEY / LLM_PLATFORM

### <a id="e011"></a>`E011` - ntfy injoignable ou envoi refusé

**Solution :** Vérifier NTFY_URL / NTFY_TOPIC, et NTFY_TOKEN (droit d'écriture sur le topic) si le serveur exige une authentification

### <a id="e012"></a>`E012` - Docker Hub rate limit (429)

**Solution :** Configurer DOCKERHUB_USERNAME + DOCKERHUB_TOKEN. Avec un digest déjà connu, le statut calculé reste affiché avec l'indication de la limite ; sinon l'image s'affiche en erreur. Nouvelle tentative automatique après le délai d'attente : Retry-After s'il est envoyé (borné à [1 min ; 6 h]), sinon la fenêtre w= de ratelimit-limit (bornée à [1 h ; 6 h]), sinon 6 h

### <a id="e014"></a>`E014` - Rate limit sur un registre OCI (GHCR/GCR/Quay)

**Solution :** Aucune configuration de credentials disponible pour ces registres en lecture anonyme. Avec un digest déjà connu, le statut calculé reste affiché avec l'indication de la limite ; sinon l'image s'affiche en erreur. Nouvelle tentative automatique après Retry-After s'il est envoyé (borné à [1 min ; 6 h]), sinon une heure plus tard

### <a id="e018"></a>`E018` - Lecture de l'état de la stack impossible avant redéploiement (Portainer injoignable, erreur HTTP ou réponse inattendue)

**Solution :** Hissage annulé, rien n'a été envoyé à Portainer. Vérifier l'accès à Portainer puis relancer le hissage

### <a id="e019"></a>`E019` - Stack déployée depuis Git

**Solution :** Hissage annulé, rien n'a été envoyé à Portainer : un redéploiement par fichier détacherait la stack de son dépôt Git. Redéployer cette stack depuis Portainer

### <a id="e020"></a>`E020` - Stack exclue (EXCLUDED_STACKS)

**Solution :** Hissage refusé, rien n'a été envoyé à Portainer. Mettre cette stack à jour manuellement sur le host

### <a id="e021"></a>`E021` - Image construite localement (build: ou image absente de tout registre) : le hissage échouerait au téléchargement

**Solution :** Hissage refusé, rien n'a été envoyé à Portainer. Ajouter pull_policy: build au service, ou redéployer la stack depuis Portainer

### <a id="e022"></a>`E022` - Liste des conteneurs ou des stacks d'un environnement illisible dans Portainer (injoignable, clé refusée, erreur HTTP)

**Solution :** L'environnement est signalé non sondé (sondage en erreur, notification), le tableau de bord affiche l'erreur, aucun hissage ne part. Vérifier l'accès à Portainer et l'état de l'environnement

### <a id="e023"></a>`E023` - Le registre a répondu par une redirection (3xx) à une demande de jeton ou de manifeste : redirection refusée par sécurité, jamais suivie (identifiants ou jeton pourraient partir vers une autre adresse)

**Solution :** Image affichée « Erreur » (« Redirection refusée par sécurité »), revérifiée au sondage suivant. Vérifier l'hôte du registre écrit dans l'image ; aucun des registres suivis (Docker Hub, GHCR, GCR, Quay) ne redirige ces requêtes

### <a id="e024"></a>`E024` - Portainer a signalé l'échec du déploiement (réponse 500 au redéploiement jusqu'à 2.40, Status 4 à partir de 2.41)

**Solution :** Hissage en échec. Le détail de l'erreur compose se lit dans Portainer : ShipKeeper ne lit pas ce message, qui peut citer des valeurs de variables. Corriger la cause puis relancer le hissage

### <a id="e025"></a>`E025` - Un déploiement de la stack est déjà en cours dans Portainer (réponse 409, Portainer 2.41 et plus)

**Solution :** Hissage refusé, rien n'a été déployé par ShipKeeper. Relancer le hissage une fois le déploiement en cours terminé

### <a id="e027"></a>`E027` - Résultat du hissage impossible à prouver : réponse de Portainer perdue sans preuve ensuite, déploiement resté en cours dans Portainer jusqu'à l'échéance, autre déploiement de la stack passé entre-temps, ou Portainer injoignable pendant le suivi

**Solution :** Résultat inconnu, ni succès ni échec : vérifier l'état de la stack dans Portainer, puis lancer un sondage

### <a id="e028"></a>`E028` - Après le déploiement, un conteneur mis à jour est arrêté ou redémarre en boucle

**Solution :** Hissage en échec : consulter les journaux du conteneur dans Portainer. Limite connue : un redémarrage en boucle très rapide peut passer inaperçu, ShipKeeper n'inspectant aucun conteneur (sécurité)

### <a id="e029"></a>`E029` - Hissage sans objet : aucune image de la stack n'a de mise à jour à appliquer (vue du tableau de bord recalculée par le serveur à la demande)

**Solution :** Hissage refusé, rien n'a été envoyé à Portainer. Le tableau de bord affichait un état périmé : il est relu. Lancer un sondage si une mise à jour est attendue
