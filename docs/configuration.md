# Configuration

Ce document liste toutes les variables d'environnement reconnues par ShipKeeper,
telles que définies par le schéma de validation Zod (`backend/config/env.ts`).
C'est la source de vérité : si une variable ne figure pas ici, elle n'est pas
lue par le backend.

Au démarrage, ShipKeeper valide l'intégralité de ces variables. Si une variable
obligatoire est absente ou mal formée, le processus s'arrête immédiatement
(`[FATAL]` sur stderr, sortie avec le code 1). Les variables listées en
`CHANGE_ME_...` dans `.env.example` sont également refusées au démarrage tant
qu'elles n'ont pas été remplacées par une vraie valeur.

## Portainer

| Variable | Obligatoire | Défaut | Contrainte de format | Rôle |
|---|---|---|---|---|
| `PORTAINER_URL` | Oui | - | URL valide | URL de base de l'instance Portainer à sonder. |
| `PORTAINER_API_KEY` | Oui | - | Chaîne non vide | Clé API Portainer. Lue uniquement dans `backend/services/portainer.ts`, jamais exportée ailleurs. |
| `SHIPKEEPER_STACK_NAME` | Oui | - | Chaîne non vide | Nom de la stack ShipKeeper elle-même dans Portainer (badge "Cette stack" au dashboard). |
| `EXCLUDED_STACKS` | Oui | - | Chaîne non vide (liste de noms séparés par des virgules) | Stacks que ShipKeeper ne hisse jamais (E020) : elles restent sondées et affichées, avec le badge « Exclue ». Doit inclure au minimum la stack Portainer elle-même si elle en est une. |

`PORTAINER_MIN_VERSION` n'existe plus : la version minimale de Portainer (2.27.0) est intégrée
au code (voir `docs/portainer-compatibility.md`). Encore définie, elle est ignorée et un WARN le
signale au démarrage ; retirez-la de votre `.env` ou de votre `docker-compose.yml`.

## Authentification

| Variable | Obligatoire | Défaut | Contrainte de format | Rôle |
|---|---|---|---|---|
| `AUTH_SECRET` | Oui | - | 64 caractères minimum | Secret de signature des JWT d'access token. Générer avec `openssl rand -hex 32`. Plus court, ShipKeeper refuse de démarrer (E006) avec un message qui donne la longueur reçue, jamais la valeur. |
| `AUTH_ACCESS_TOKEN_TTL` | Non | `900` (15 min) | Nombre positif (secondes) | Durée de vie de l'access token. |
| `AUTH_REFRESH_TOKEN_TTL` | Non | `28800` (8 h) | Nombre positif (secondes) | Durée de vie du refresh token, stocké en base et révocable. |
| `AUTH_PROXY_ENABLED` | Non | `false` | Chaîne `'true'`/autre, convertie en booléen | Active le mode d'authentification déléguée à un reverse proxy de confiance (Authelia, Authentik, Traefik ForwardAuth). |
| `AUTH_PROXY_HEADER` | Non | `Remote-User` | Chaîne libre | Nom du header HTTP contenant le nom d'utilisateur transmis par le proxy. |
| `AUTH_PROXY_SECRET` | Si `AUTH_PROXY_ENABLED=true` | - | 32 caractères minimum (chaîne vide traitée comme absente) | Secret partagé avec le proxy, comparé à l'en-tête `X-Proxy-Auth-Secret`. Générer avec `openssl rand -hex 32`. Absent alors que le mode proxy est actif : refus de démarrer (E015). |
| `AUTH_PROXY_TRUSTED_IPS` | Non | - | Liste de CIDR séparés par des virgules (chaîne vide traitée comme absente) | Allowlist additionnelle sur l'IP du socket, jamais sur `X-Forwarded-For` (voir `docs/authentication.md`). |
| `SETUP_TOKEN_TTL_SECONDS` | Non | `900` (15 min) | Nombre positif (secondes ; chaîne vide traitée comme absente) | Durée de vie du jeton d'installation affiché dans le journal au premier démarrage. |

Ces trois dernières variables sont transmises par le `docker-compose.yml` du dépôt sous la forme `${VAR:-}` :
non définies sur l'hôte, elles arrivent vides et valent leur défaut. Le défaut de 900 secondes n'est écrit que dans
`backend/config/env.ts`.

## Registre Docker Hub

| Variable | Obligatoire | Défaut | Contrainte de format | Rôle |
|---|---|---|---|---|
| `DOCKERHUB_USERNAME` | Non | - | Optionnelle (chaîne vide traitée comme absente) | Identifiant Docker Hub, pour lever la limite de pulls anonymes (100/6h). |
| `DOCKERHUB_TOKEN` | Non | - | Optionnelle (chaîne vide traitée comme absente) | Jeton Docker Hub associé à `DOCKERHUB_USERNAME`. |

Le statut « Connecté » de Paramètres > Connexions est un test réel : une demande de token pull
sur `auth.docker.io` (sans lecture de manifest, donc sans consommer de pull).

## LLM et Airflow : retirés de la V1

Les résumés de changelog par LLM et l'intégration Airflow ne font pas partie de la V1 (V1, T11) :
absents de l'interface, de `.env.example` et du `docker-compose.yml`, sans avertissement au démarrage. Le code
reste en place, inactif (`shared/features.ts`). Une installation qui définit encore `LLM_PLATFORM`, `LLM_URL`,
`LLM_API_KEY`, `LLM_MODEL`, `AIRFLOW_URL` ou `AIRFLOW_TOKEN` démarre normalement : ces variables sont ignorées,
une valeur mal formée aussi.

## Notifications

| Variable | Obligatoire | Défaut | Contrainte de format | Rôle |
|---|---|---|---|---|
| `NTFY_URL` | Non | - | URL valide | Serveur ntfy pour les notifications push. |
| `NTFY_TOPIC` | Non | - | 1 à 64 caractères `[-_A-Za-z0-9]` (règle des topics ntfy) - refus au démarrage sinon | Topic ntfy sur lequel publier. |
| `NTFY_TOKEN` | Non | - | Optionnelle (chaîne vide traitée comme absente) | Token d'accès, envoyé en `Authorization: Bearer`. Requis seulement si le serveur ntfy a un contrôle d'accès. |

ntfy n'est actif que si `NTFY_URL` **et** `NTFY_TOPIC` sont renseignés (configuration partielle
signalée au démarrage), puis activé dans Paramètres > Notifications.

`NTFY_TOKEN` n'a besoin **que du droit d'écriture** sur `NTFY_TOPIC` (ex. `ntfy access <user>
<topic> write-only`). Le statut de connexion valide le token (`GET /v1/account`), pas ses droits
sur le topic : un droit d'écriture manquant apparaît à l'envoi, dans les logs (`E011`), pas dans
le statut. Les notifications sont rédigées en `DEFAULT_LANGUAGE`.

## Planification

| Variable | Obligatoire | Défaut | Contrainte de format | Rôle |
|---|---|---|---|---|
| `CRON_SCHEDULE` | Non | `0 23 * * 0` (dimanche 23h) | Chaîne libre - aucune validation de syntaxe cron dans le schéma | Expression cron du sondage automatique. |
| `DEPLOY_TIMEOUT_SECONDS` | Non | `180` | Nombre positif | Délai au-delà duquel un déploiement en cours est considéré comme interrompu. |
| `MAX_CONCURRENT_DEPLOYS_PER_ENV` | Non | `2` | Nombre positif | Nombre de déploiements simultanés autorisés par environnement Portainer. |
| `STALE_RETRY_MAX_ATTEMPTS` | Non | `12` | Entier positif | Nombre de tentatives du cron de re-vérification avant d'abandonner un digest marqué `cache_stale`. |

## Base de données

| Variable | Obligatoire | Défaut | Contrainte de format | Rôle |
|---|---|---|---|---|
| `DB_PATH` | Non | `./data/shipkeeper.db` | Chaîne libre | Chemin du fichier SQLite. |
| `DB_BACKUP_BEFORE_MIGRATE` | Non | `true` | Chaîne `'true'`/autre, convertie en booléen | Active la sauvegarde automatique de la base avant chaque application de migrations. |
| `DB_BACKUP_RETENTION` | Non | `10` | Nombre positif | Nombre de sauvegardes conservées (rotation automatique). |

## Application

| Variable | Obligatoire | Défaut | Contrainte de format | Rôle |
|---|---|---|---|---|
| `LOG_LEVEL` | Non | `info` | Enum : `debug` \| `info` \| `warn` \| `error` | Niveau de verbosité des logs Pino. |
| `LOG_RETENTION_DAYS` | Non | `90` | Nombre positif | Durée de rétention des logs en base (en jours). |
| `LOG_PURGE_TIME` | Non | `03:00` | Chaîne libre - aucune validation de format horaire dans le schéma | Heure quotidienne de purge des logs expirés. |
| `ALLOWED_ORIGINS` | Non | - | Optionnelle (liste d'origines séparées par des virgules, découpée dans `backend/index.ts`) | Origines autorisées pour CORS. Laisser vide si le frontend est servi par le backend. |
| `NODE_ENV` | Non | `production` | Enum : `development` \| `production` \| `test` | Environnement d'exécution. Influence entre autres le flag `secure`/`sameSite` des cookies d'auth. |
| `PORT` | Non | `3000` | Nombre positif | Port d'écoute interne du serveur Express. |
| `DEFAULT_LANGUAGE` | Non | `en` | Enum : `fr` \| `en` (chaîne vide traitée comme absente) | Langue des notifications ntfy, et de l'interface tant qu'aucune langue n'a été choisie dans Paramètres sur ce navigateur (choix stocké dans le `localStorage`, prioritaire). |

### `PUID` / `PGID` - hors périmètre Zod

`PUID` et `PGID` ne figurent **pas** dans le tableau ci-dessus car elles ne
sont jamais lues par `backend/config/env.ts` ni validées par Zod. Elles sont
lues et validées exclusivement par `docker-entrypoint.sh` (shell, avant que
le processus Node ne démarre) : entier positif obligatoire (défaut `1001` si
absente), rejet fatal si `0` (racine) ou non numérique. Rôle : UID/GID
appliqués à l'utilisateur `shipkeeper` dans le conteneur pour les permissions
sur `/app/data`.

---

## Divergences et points non confirmés

Voir le rapport de fin de mission (section "Divergences code vs spec" et
"Points non confirmés") pour le détail concernant cette page.
