# Compatibilité Portainer

Ce document décrit, à partir du code réel (`backend/services/portainer.ts` et
`backend/config/env.ts`), ce que ShipKeeper attend de votre instance Portainer
avant de décider si votre version est compatible.

## Vérification de Portainer et seuils de version

ShipKeeper vérifie Portainer au démarrage, puis toutes les 60 secondes
(`PORTAINER_CHECK_INTERVAL_MS`, `backend/services/portainerStatus.ts`). Le résultat est mis en
cache : c'est la seule source de l'état affiché (bandeau) et du refus du hissage. Aucun cas
n'arrête le processus.

### La vérification : deux appels en lecture seule

`checkPortainer()` (`backend/services/portainer.ts`) renvoie un résultat typé
`ok` / `unreachable` / `auth_failed` / `too_old`, avec la version détectée. Chaque appel est
borné à 10 secondes.

1. **Version : `GET /api/system/status`.** Route publique de Portainer (`bouncer.PublicAccess`),
   identique en 2.27.0, 2.39.4 et 2.45.2 (`api/http/handler/system/handler.go`, `publicRouter`).
   Réponse : `portainer.Status`, soit `{ "Version": "2.45.2", "InstanceID": "…" }`
   (`api/portainer.go`). Erreur réseau, HTTP non 2xx ou `Version` illisible → `unreachable`.
   L'ancienne route `/api/status` n'est plus appelée : elle est dépréciée dans le code Portainer
   (« will be removed in the future ») et y écrit un WARN à chaque appel
   (`statusInspectDeprecated`).
2. **Clé API : `GET /api/users/me`.** `/api/system/status` étant public, une clé invalide y obtient
   `200` : il ne détecte pas un `401`. `/api/users/me` est en `bouncer.AuthenticatedAccess` sur
   les trois versions (`api/http/handler/users/handler.go`) : accessible à tout utilisateur
   authentifié, administrateur ou non, et une clé invalide y obtient `401`
   (`mwAuthenticateFirst`, « The authorization token is invalid »). Coût : une lecture de
   l'utilisateur par son identifiant dans la base Portainer (`user_inspect_me.go`), sans appel
   Docker ni réseau. Le corps de la réponse n'est jamais lu ni journalisé. `401` (clé refusée)
   ou `403` (clé reconnue, sans les droits nécessaires) → `auth_failed` : Portainer a répondu ;
   erreur réseau ou autre HTTP non 2xx → `unreachable`.
3. Version comparée au seuil de compatibilité → `too_old` ou `ok`.

Le journal suit les **changements d'état**, jamais chaque vérification : `error` avec
`E001` / `E002` / `E003` à l'entrée dans l'état, `info` au retour à `ok`. Une version trop
ancienne est de nouveau journalisée à chaque changement de version détecté.

### Seuil de compatibilité : 2.27.0

Constante `PORTAINER_MIN_COMPATIBLE_VERSION` (`backend/services/portainerCompatibility.ts`),
plus de variable d'environnement : `PORTAINER_MIN_VERSION` est ignorée (WARN au démarrage si
elle est encore définie). 2.27.0 est la borne basse de la plage sur laquelle la sémantique du
redéploiement a été vérifiée dans le code source (voir « Sémantique du redéploiement »
ci-dessous).

En dessous du seuil :

- `POST /api/stacks/:id/redeploy` répond `409` `{ error: 'HOIST_BLOCKED', code: 'E003',
  portainerStatus: 'too_old' }`, sans créer de job ni appeler Portainer. Le job qui démarrerait
  malgré tout (en attente d'un créneau) échoue avant toute lecture ou écriture vers Portainer ;
- boutons HISSER désactivés, avec une infobulle ;
- bandeau rouge persistant, tous rôles : « Portainer X détecté, version minimale requise
  2.27.0. Le hissage est désactivé. » ;
- les sondages restent permis.

Le même refus (`409 HOIST_BLOCKED`) s'applique quand Portainer est injoignable (`E001`) ou
refuse la clé (`E002`).

### Seuil de maintenance

Liste `{ ligne, fin de support }` livrée avec le code (`PORTAINER_SUPPORT_LINES`), relevée sur
<https://docs.portainer.io/start/lifecycle> (date de vérification en commentaire). Calcul local,
sans appel réseau. Une ligne est maintenue jusqu'au dernier jour du mois de fin de support. Une
version plus récente que la dernière ligne listée est considérée comme maintenue. Version non
maintenue : WARN au démarrage, bandeau ambre fermable pour la session, aucun blocage.

### `GET /api/portainer/status`

Authentifié, tous rôles (Viewers compris), servi depuis le cache : aucune requête ne déclenche
d'appel vers Portainer. Absent de `/api/config/public` (non authentifié).

```json
{
  "status": "ok",
  "checkedAt": "2026-10-31T10:00:00.000Z",
  "version": "2.33.6",
  "compatible": true,
  "maintained": false,
  "minimumRequired": "2.27.0",
  "maintainedLines": [{ "line": "2.39", "endOfSupport": "2026-11" }, { "line": "2.45", "endOfSupport": "2027-05" }]
}
```

`version` est la dernière version détectée, conservée si Portainer devient injoignable ; `null`
tant qu'aucune n'a été lue (`compatible` et `maintained` sont alors `null`).

Mise à jour des seuils à chaque release : `docs/dev/portainer-compatibility-maintenance.md`.

## Endpoints Portainer réellement appelés

Liste exhaustive obtenue par lecture de tous les appels à `portainerFetch()`
dans `backend/services/portainer.ts` :

| Endpoint | Méthode | Fonction appelante | Usage |
|---|---|---|---|
| `/api/system/status` | GET | `checkPortainer` | Version de Portainer (route publique). Au démarrage puis toutes les 60 s. |
| `/api/users/me` | GET | `checkPortainer` | Validité de la clé API (`401`/`403` → `auth_failed`). Au démarrage puis toutes les 60 s ; corps jamais lu. |
| `/api/endpoints` | GET | `getEnvironments` | Découverte de tous les environnements Portainer. |
| `/api/endpoints/{id}` | GET | `getEnvironment` | Récupération ciblée d'un seul environnement (sondage restreint à un environnement, sans lister tous les autres). |
| `/api/endpoints/{id}/docker/info` | GET | `getEnvironmentPlatform` | Architecture et OS réels de l'environnement Docker (les champs `Info` sont vides sur `/api/endpoints` et `/api/endpoints/{id}`). |
| `/api/stacks?filters={"EndpointID":X}` | GET | `getEnvironments`, `getEnvironment`, `getStacksForEnvironment` | Liste des stacks Portainer d'un environnement (comptage, rattachement `portainerStackId` et détection des stacks Git par la présence de `GitConfig`/`AutoUpdate`). |
| `/api/endpoints/{id}/docker/containers/json?all=true` | GET | `getStacksForEnvironment` | Découverte des stacks/services via les labels `com.docker.compose.project` / `com.docker.compose.service` des conteneurs (y compris arrêtés, `all=true`). |
| `/api/stacks/{id}/file` | GET | `getStackFile`, `redeployStack` | Récupération du contenu compose actuel d'une stack. |
| `/api/stacks/{id}` | GET | `getStackIdentity` | Lecture du `Name` et de l'`EndpointId` réels de la stack visée par un hissage, à la route puis au démarrage du job. |
| `/api/stacks/{id}` | GET | `redeployStack` (via `readStackStateForRedeploy`) | Relecture, juste avant le PUT, de l'état que le PUT remplacerait (`Env`, `Option.Prune`) et détection des stacks Git (`GitConfig`, `AutoUpdate`). |
| `/api/stacks/{id}?endpointId={X}` | PUT | `redeployStack` | Redéploiement d'une stack : `stackFileContent` et `env` relus, `prune` = `Option.Prune` relu, `pullImage: true`. Voir « Sémantique du redéploiement » ci-dessous. |
| `/api/endpoints/{id}/docker/images/{imageId}/json` | GET | `getImageInspection` | Inspection d'une image locale (lecture de `RepoDigests` uniquement). |
| `/api/endpoints/{id}/docker/containers/json` | GET | `getContainerDigests` | Association image → `ImageID` pour les conteneurs en cours d'exécution (sans `all=true`, donc conteneurs actifs uniquement). |

## Sémantique du redéploiement (`PUT /api/stacks/{id}`)

Vérifiée le 2026-10-20 dans le code source Portainer, `api/http/handler/stacks/stack_update.go`,
sur les 55 versions publiées de 2.27.0 à 2.45.2 (2.27.0, 2.39.4 et 2.45.2 lues en détail) :

| Champ du payload | Sémantique côté Portainer | Versions |
|---|---|---|
| `env` | **Remplace** `stack.Env` (`stack.Env = payload.Env`, compose et swarm) | toutes |
| `stackFileContent` | **Remplace** le fichier stocké - ShipKeeper renvoie le fichier relu via `/file` | toutes |
| `prune` | Swarm : utilisé au déploiement, et **persisté** dans `stack.Option.Prune` à partir de 2.36. Compose : champ absent avant 2.40 (ignoré), puis utilisé et **persisté** | toutes |
| `pullImage` | Action de déploiement, non persistée. Déprécié depuis 2.36 au profit de `RepullImageAndRedeploy` (`RepullImageAndRedeploy \|\| PullImage`), toujours honoré en 2.45.2 | toutes |

- **`endpointId` du PUT** : obligatoire, et il **réécrit** `stack.EndpointID` s'il diffère, avant
  de déployer sur cet environnement. Une valeur fausse rattacherait donc la stack au mauvais
  environnement. Vérifié le 2026-10-31 dans `stack_update.go` : lignes 91-99 en 2.27.0, 93 et
  118-122 en 2.39.4, 101 et 169-173 en 2.45.2. `GET /api/stacks/{id}` expose cette même valeur sous
  `EndpointId` (`api/portainer.go` : ligne 1042 en 2.27.0, 1171 en 2.39.4, 1280 en 2.45.2).
  ShipKeeper la relit et n'accepte aucun environnement du client (`getStackIdentity`).
- Le décodage du payload n'applique que `Validate()` (`StackFileContent` non vide) ; les balises
  `validate` et les champs inconnus sont ignorés (`pkg/libhttp/request/payload.go`) - un `Env`
  contenant des valeurs vides est renvoyé sans risque.
- `GET /api/stacks/{id}` renvoie `Env` au même format sur toute la plage
  (`[]Pair{name, value}`, `json:"Env"`, `api/portainer.go`) ; `null` pour une stack créée sans
  variables. En 2.45, la réponse est un `stackResponse` qui embarque `portainer.Stack`.
- **Stacks Git** : le PUT par fichier détache la stack de son dépôt et arrête son auto-update
  dans toutes les versions (`stack.GitConfig = nil` jusqu'à 2.39, `stack.WorkflowID = 0` +
  `DetachStackArtifact` en 2.45). ShipKeeper refuse donc le hissage d'une stack Git (E019).
  La liste `GET /api/stacks` suffit à griser HISSER en amont, sans appel par stack : vérifié le
  2026-10-31 dans `api/http/handler/stacks/stack_list.go` et `api/portainer.go` (2.27.0, 2.39.0,
  2.45.2), le handler renvoie des `portainer.Stack` complets, `GitConfig` et `AutoUpdate` compris
  (en 2.45, `GitConfig` est rempli par `fillStackGitConfig`). Seul le mot de passe y est retiré :
  l'URL du dépôt et l'identifiant restent présents, d'où l'exposition d'un simple booléen `gitManaged`.
  L'endpoint dédié `PUT /api/stacks/{id}/git/redeploy` remplace lui aussi `Env`
  (`stack.Env = payload.Env` ; en 2.45 seulement si `Env` est fourni) - non utilisé par ShipKeeper.
- **Synchrone / asynchrone** (pour le suivi des déploiements, non traité ici) : le PUT est
  synchrone jusqu'à 2.40.0 inclus ; à partir de 2.41.0, le déploiement compose/swarm part en
  arrière-plan (`go stackDeploy`) et le PUT répond avant la recréation des conteneurs.
- **Recréation des conteneurs par `pullImage: true`** (compose ; pour le suivi des hissages,
  `docs/dev/design-b-deploy-tracking.md` §1.3 et §3.4). Vérifié le 2026-11-14 dans `stack_update.go`
  sur les 47 tags de 2.27.0 à 2.40.0, en relevant les deux derniers arguments de
  `CreateComposeStackDeploymentConfig[Tx]` (`forcePullImage`, `forceCreate`) :

  | Versions | Arguments | Effet |
  |---|---|---|
  | 2.27.0 → 2.35.0 | `payload.PullImage, false` (2.27.0 l. 216-223) | pull, puis `up` **sans** `--force-recreate` : seuls les conteneurs dont la configuration ou l'image a changé sont recréés, les autres gardent leur `Id` |
  | 2.36.0 → 2.45.2 | `payload.RepullImageAndRedeploy, payload.RepullImageAndRedeploy` (2.36.0 l. 240-246 ; 2.39.4, 2.40.0, 2.41.0, 2.45.2 déjà relus) | pull, puis `up --force-recreate` : **tous** les conteneurs de la stack sont recréés (nouvel `Id`) |

  Chaîne en 2.27.0 : `deployment_compose_config.go` l. 27 et 92 (`forcePullImage, forceCreate` →
  `DeployComposeStack`), `deployer.go` l. 64-72 (`Pull` si `forcePullImage`, puis
  `Up(… ForceRecreate: forceRecreate)`), `pkg/libstack/compose/composeplugin.go` l. 145-148
  (`api.RecreateForce` seulement si `ForceRecreate`). Sans politique, docker/compose v2.31.0
  (version de `go.mod` en 2.27.0) recrée un conteneur si son empreinte de configuration ou le digest
  de son image a changé (`pkg/compose/convergence.go` l. 326-341, `mustRecreate`).
  Autres points de 2.27.0 utiles au suivi : `UpdateDate` n'est écrit qu'après un déploiement réussi
  (`stack_update.go` l. 137, 147, 150) ; un `up` en échec est suivi d'un `Down` de la stack
  (`deployer.go` l. 70-75).
  **Conséquence** : de 2.27.0 à 2.35.0, « tous les conteneurs ont un nouvel `Id` » n'est **pas** un
  signal de fin du hissage ; seuls les conteneurs dont l'image change en ont un.

**Matrice de tests à prévoir** : ces sémantiques ne sont vérifiées que par lecture du code
source et par des tests sur mocks. Le futur `ci.yml` doit rejouer le redéploiement contre de
vrais Portainer (images officielles) : version minimale supportée, LTS courante, dernière
version publiée - en vérifiant après hissage que `Env`, `Option.Prune` et le rattachement Git
d'une stack sont inchangés.

## Comportement sur erreurs Portainer (hors démarrage)

- Toute réponse `401` d'un appel `portainerFetch()` lève une erreur
  `PORTAINER_AUTH_FAILED`, propagée jusqu'à interrompre l'opération en cours,
  avec un simple `logger.warn` (une erreur réseau aussi). L'état `auth_failed` /
  `unreachable` est journalisé en `error` (`E002` / `E001`) une seule fois par
  changement d'état par `portainerStatus.ts`, jamais à chaque appel, et jamais
  en `fatal` : le processus continue en mode dégradé (spécification interne §10).
- Les autres erreurs HTTP (non-`401`) sont logguées (`logger.error`) avec le
  corps de réponse Portainer filtré de son champ `Env` avant d'être inclus
  dans les logs, puis l'erreur est levée avec un message
  `PORTAINER_HTTP_ERROR_{status}`.
- Pour `getEnvironments`, `getEnvironment`, `getImageInspection`,
  `getContainerDigests` et les appels internes à `getStacksForEnvironment` :
  une erreur non-401 est absorbée (retour d'une liste/valeur vide ou `null`,
  avec `logger.warn`) plutôt que de faire échouer tout le sondage - sauf si
  l'erreur est `PORTAINER_AUTH_FAILED`, qui est toujours repropagée.

## Contraintes documentées dans le code

- Le champ `Env` de toute réponse Portainer contenant des stacks/conteneurs
  est explicitement omis des types (`PortainerEndpointRaw`, `PortainerStackRaw`)
  ou retiré via `stripEnv()` avant traitement ou avant d'être inclus dans un
  log d'erreur.
- `getImageInspection` ne lit jamais le champ `Config` de la réponse Docker
  (uniquement `RepoDigests`), par construction, pour éviter toute fuite de
  `Config.Env`.
- `/api/endpoints` et `/api/endpoints/{id}` renvoient un instantané résumé où
  les champs `Info` sont vides - c'est pourquoi la détection d'architecture
  passe par le endpoint dédié `/api/endpoints/{id}/docker/info`.
- Si l'architecture Docker retournée n'est pas reconnue (mappée uniquement
  `x86_64 → amd64` et `aarch64 → arm64`) ou si l'OS n'est pas `linux`,
  `getEnvironmentPlatform` retourne `null` et logue un avertissement ; le
  code appelant retombe alors sur une résolution de manifeste par défaut
  (amd64/linux).

---

## Divergences et points non confirmés

Voir le rapport de fin de mission pour le détail concernant cette page.
