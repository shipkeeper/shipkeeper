# Conception B - Suivi fiable d'un HISSER sur Portainer 2.27 à 2.45+

> Statut : **conception revue, décisions prises** (§10). Étape 1 implémentée sur cette branche ; le reste ne l'est pas. Branche `fix/deploy-tracking` (depuis `develop`, 403a9f6).
> Rédigé le 2026-11-11. Sources Portainer lues dans le code des tags publiés (liens en §1.6) ; aucun appel
> à un Portainer réel.

## 0. Résumé

- **Le PUT ne dit pas la même chose selon la version.** Jusqu'à 2.40, `PUT /api/stacks/{id}` déploie
  *dans* la requête : 200 = `docker compose up` a réussi, 500 = échec. À partir de 2.41.0, il marque la
  stack `Status = 3` (déploiement en cours), répond 200 **avant** de déployer, et le déploiement tourne en
  arrière-plan (au plus 15 min) puis écrit `Status = 1` (actif) ou `4` (erreur). ShipKeeper déclare
  aujourd'hui `success` dès la réponse du PUT ([deployQueue.ts:258-277](../../backend/services/deployQueue.ts#L258-L277)) :
  **faux succès garanti sur 2.41+** dès qu'un déploiement échoue.
- **Trois autres défauts du code actuel, sur toutes les versions** :
  1. le PUT n'a pas de délai explicite, donc il hérite des 300 s d'undici. Un PUT synchrone (2.39) qui
     télécharge une grosse image au-delà de 5 min est déclaré `error` alors que Portainer continue et réussit :
     **faux échec** ;
  2. la vérification attend que l'empreinte `ImageManifestDescriptor` change sur **tous** les conteneurs.
     Cette empreinte est nulle sur un hôte sans containerd image store (host-c) et ne change pas pour un
     service sans mise à jour : la vérification va jusqu'au délai (E009) dans ces deux cas ;
  3. au redémarrage, `verifying = 1` n'est jamais remis à zéro ([deployQueue.ts:45-66](../../backend/services/deployQueue.ts#L45-L66)) :
     la stack reste bloquée « hissage en cours » (backlog, cas de l'auto-mise à jour de ShipKeeper sur 2.41+).
- **Proposition** : une machine d'états persistée (`queued → running → deploying → verifying →
  success | error | unknown`). La fin du déploiement est lue d'après **ce que la réponse du PUT montre**
  (statut 3 ou non), pas d'après la seule version annoncée. Un **repli prouvé** vaut pour toutes les
  versions : l'observation des seuls conteneurs dont l'image change (nouvel `Id`, nouvel `ImageID`), les autres
  n'étant recréés qu'à partir de 2.36 (§1.3, vérifié dans le code). Le succès exige la preuve que **chaque conteneur dont l'image change tourne sur la
  nouvelle image**. Sans preuve à l'échéance, le résultat est **inconnu**, jamais un succès. Au redémarrage,
  un job dont le PUT a pu partir **reprend son observation** au lieu d'être déclaré interrompu ; c'est ce qui
  règle l'auto-mise à jour de ShipKeeper.
- **Livraison** : 6 étapes livrables séparément, environ 11 commits (§9). L'étape 1 (remise à zéro de
  `verifying` au redémarrage) est utile seule et immédiatement.

---

## 1. Faits établis (question 1) : `PUT /api/stacks/{id}` selon la version

Sources : code Portainer CE des tags `2.39.4`, `2.40.0`, `2.41.0`, `2.45.2`, téléchargé depuis
`raw.githubusercontent.com/portainer/portainer/<tag>/…` et `codeload.github.com` (archives des tags), plus la FAQ
officielle. Extraits bruts en annexe A.

### 1.1 Jusqu'à 2.40 : synchrone, résultat dans la réponse

`api/http/handler/stacks/stack_update.go` (2.39.4) :
- tout le handler s'exécute dans **une transaction** `DataStore.UpdateTx` (l. 99-107) ;
- `updateComposeStack` appelle `composeDeploymentConfig.Deploy()` **dans la requête** (l. 256). En cas
  d'erreur : retour arrière du fichier compose et `httperror.InternalServerError(err.Error(), err)` → **500** ;
- après un déploiement réussi seulement : `stack.UpdatedBy`, **`stack.UpdateDate = time.Now().Unix()`** (l. 170), puis
  `tx.Stack().Update`, et la transaction est validée ;
- `api/stacks/deployments/deployer.go` (2.39.4) : `Pull` et `Up` avec `context.TODO()`. **Aucun délai côté
  Portainer**, et le déploiement **ne s'arrête pas** si le client coupe la connexion ;
- `api/http/server.go` (2.39.4) : aucun `ReadTimeout`/`WriteTimeout` ; le serveur ne coupe pas une requête
  longue.
- 2.40.0 : même structure (`composeDeploymentConfig.Deploy()` l. 267, aucun `go stackDeploy`).

**Conséquence** : 200 prouve que `docker compose up` a réussi ; 500 prouve l'échec. Si le client perd la
réponse (délai, coupure, ShipKeeper tué), **un `UpdateDate` qui a changé depuis le relevé fait juste avant le
PUT prouve le succès**, puisqu'il n'est écrit qu'après un déploiement réussi, dans la même transaction. La
comparaison se fait **entre deux valeurs lues dans Portainer**, jamais avec l'heure de ShipKeeper (§3.4).

### 1.2 À partir de 2.41.0 : asynchrone, résultat dans le statut de la stack

`stack_update.go` (2.41.0) :
- l. 124 : si `stack.Status == StackStatusDeploying` → **409** « Stack deployment is already in progress » ;
- l. 182 : `stackutils.PrepareStackStatusForDeployment(stack)`, puis persistance, puis la réponse
  **200 avec la stack** ;
- l. 291 : **`go stackDeploy(...)`**. Dans `stackDeploy` (l. 374-442) : contexte de **15 min**
  (`context.WithTimeout(..., 15*time.Minute)`), `Deploy(ctx)`, puis `UpdateStackStatusFromDeploymentResult`.
- 2.45.2 : même schéma (`go stackDeploy` l. 152, garde 409 l. 165). Le déploiement « en ligne »
  (`stackDeployInline`, borné par `InlineDeployTimeout = 1 min`) est réservé aux stacks **Kubernetes**
  (l. 137-146), hors du périmètre de ShipKeeper.

`api/stacks/stackutils/stack_status.go` (identique en 2.41.0 et 2.45.2, au délai inline près) :

| Fonction | Effet |
|---|---|
| `PrepareStackStatusForDeployment` | `DeploymentStartStatus = Status` ; `Status = 3` ; `DeploymentStatus = [{Status: 3, Time: now}]` (**historique remis à zéro**) |
| `UpdateStackStatusFromDeploymentResult(err)` | erreur : `Status = 4` + entrée `{Status: 4, Time, Message: err.Error()}` ; succès : `Status = 1` + entrée `{Status: 1, Time}` |

`api/portainer.go` (2.41.0) : `StackStatus` vaut `1` actif, `2` inactif, `3` déploiement en cours, `4` erreur
(l. 2240-2244) ; champs `Status`, `DeploymentStartStatus`, `DeploymentStatus []StackDeploymentStatus{Status, Time, Message}`
(l. 1224-1255, l. 330-334). En 2.39.4 n'existent que `Status` 1 et 2 (l. 2162-2164), et ni `DeploymentStatus`
ni `DeploymentStartStatus`.

**Redémarrage de Portainer pendant un déploiement** : `api/cmd/portainer/main.go` (2.41.0, l. 642-675)
`recoverStaleDeployingStacks` repasse toute stack en `Status = 3` à `4`, avec le message « Deployment interrupted by
server restart ». Une stack ne reste donc pas bloquée en 3 après un redémarrage de Portainer. Elle peut y rester
seulement si l'écriture finale du statut échoue (journal `Failed to update stack status after async deployment`,
l. 436) : cas rare, couvert par notre délai.

**Documentation officielle** (FAQ Portainer, « Why did my API client start getting 409 errors after upgrading ») :
à partir de 2.41.0, la création et la mise à jour de stack ainsi que le redéploiement Git sont asynchrones ;
« A 200 from `PUT /api/stacks/{id}` means the update was accepted, not that deployment finished » ; continuer à
interroger tant que `Status == 3` ; `Status == 2` signifie une stack arrêtée, pas un déploiement en cours.

### 1.3 Conteneurs recréés par un hissage, selon la version (D10, vérifié le 2026-11-14)

Relevé des deux derniers arguments de `CreateComposeStackDeploymentConfig[Tx]` (`forcePullImage`, `forceCreate`)
dans `stack_update.go`, sur les 47 tags de 2.27.0 à 2.40.0, plus 2.41.0 et 2.45.2 :

| Versions | Arguments | Conteneurs recréés par le hissage |
|---|---|---|
| **2.27.0 → 2.35.0** | `payload.PullImage, false` (2.27.0 l. 216-223 ; 2.35.0 l. 216-223) | pull, puis `up` **sans** `--force-recreate` : **seuls ceux dont l'image ou la configuration change** ; les autres gardent leur `Id` |
| **2.36.0 et plus** | `payload.RepullImageAndRedeploy, payload.RepullImageAndRedeploy`, avec `RepullImageAndRedeploy = RepullImageAndRedeploy \|\| PullImage` (2.36.0 l. 240-246 ; 2.39.4 l. 240-246 ; 2.40.0 l. 242-249 ; 2.41.0 l. 254-261 ; 2.45.2 l. 296-303) | pull, puis `up --force-recreate` : **tous**, nouvel `Id` partout |

Chaîne : `deployer.go` (`Pull` si `forcePullImage`, puis `Up(… ForceRecreate: forceRecreate)`, 2.27.0 l. 64-72),
puis `pkg/libstack/compose/composeplugin.go` (`api.RecreateForce` seulement si `ForceRecreate` : 2.27.0 l. 145-148,
2.41.0 l. 151-152). Sans politique, docker/compose (v2.31.0 en 2.27.0) recrée un conteneur si son empreinte de
configuration ou le digest de son image a changé (`pkg/compose/convergence.go` l. 326-341, `mustRecreate`).
En 2.27.0, un `up` en échec est suivi d'un `Down` de la stack (`deployer.go` l. 70-75) : ses conteneurs disparaissent.

**Conséquence** : sur toutes les versions, les conteneurs dont l'image change ont un nouvel `Id` **et** un nouvel
`ImageID`. Les autres sont recréés (2.36+) ou laissés en place (2.27 à 2.35) : ils ne disent rien de la fin du
hissage. Le repli (§3.4) ne s'appuie donc que sur les premiers.

### 1.4 Ce qui permet de savoir « terminé, réussi, échoué »

| Signal | 2.27 à 2.40 | 2.41+ | Accès sans `Env` |
|---|---|---|---|
| Code HTTP du PUT | **décisif** (200 / 500) | 200 = accepté seulement ; 409 = déjà en cours | corps de réponse ignoré, sauf `Status` et `DeploymentStatus[0].Time` lus par un schéma qui écarte le reste (§5) |
| `GET /api/stacks/{id}` → `Status` | 1 ou 2, jamais 3 | **décisif** : 3 en cours, 1 réussi, 4 échoué | schéma Zod limité à `Status`, `DeploymentStatus[].{Status,Time}`, `UpdateDate` |
| `DeploymentStatus[0].Time` | absent | identifie **notre** déploiement (remis à zéro par chaque nouveau déploiement) | idem |
| `DeploymentStatus[].Message` | absent | texte de l'erreur compose | **non lu** (D4) : peut citer des valeurs interpolées |
| `UpdateDate` | **preuve de succès** s'il a changé depuis le relevé fait avant le PUT (`update_date_before`) | écrit avant le déploiement : ne prouve rien | idem |
| `containers/json?all=true` : `Id`, `ImageID`, `State`, label `com.docker.compose.service` | repli | repli et vérification | liste sans `Env` (déjà utilisée) |
| `RestartCount`, `State.StartedAt`, santé | **non utilisés** | **non utilisés** | uniquement dans `containers/{id}/json`, qui contient `Config.Env` : appel exclu (§5) |
| Événements Docker (`/docker/events`) | non retenus | non retenus | flux long, filtrage délicat, rien de plus que la liste |

### 1.5 Délai du client HTTP de ShipKeeper

`rawPortainerFetch` ([portainer.ts:98-107](../../backend/services/portainer.ts#L98-L107)) appelle le `fetch` global
de Node (undici) sans `signal`. Les délais par défaut d'undici sont `headersTimeout` et `bodyTimeout` de
**300 s** ([documentation undici](https://undici.nodejs.org/#/docs/api/Client)). Sur 2.39, un PUT dont le
téléchargement dépasse 5 min lève `HeadersTimeoutError`, et le job est déclaré `error` alors que Portainer termine
et valide le déploiement (§1.1). Un proxy inverse devant Portainer peut couper plus tôt (souvent 60 s), avec une
réponse 504.

### 1.6 Liens

- Code : `https://github.com/portainer/portainer/blob/<tag>/api/http/handler/stacks/stack_update.go` (tags 2.39.4,
  2.40.0, 2.41.0, 2.45.2) ; `…/api/stacks/stackutils/stack_status.go` ; `…/api/portainer.go` ;
  `…/api/cmd/portainer/main.go` ; `…/api/stacks/deployments/deployer.go` ;
  `…/pkg/libstack/compose/composeplugin.go` ; `…/api/http/server.go`.
- FAQ : [Why did my API client start getting 409 errors after upgrading](https://docs.portainer.io/faqs/troubleshooting/stacks-deployments-and-updates/why-did-my-api-client-start-getting-409-errors-after-upgrading.md).
- Notes de version : [docs.portainer.io/release-notes](https://docs.portainer.io/release-notes.md) (le texte complet
  de 2.41 n'a pas été retrouvé dans les résultats de recherche ; la FAQ ci-dessus et le code font foi).
- undici : [Client, headersTimeout / bodyTimeout](https://undici.nodejs.org/#/docs/api/Client).

---

## 2. Code actuel (question 3)

### 2.1 `backend/services/deployQueue.ts`

| Lieu | Ce que fait le code | Problème |
|---|---|---|
| [45-66](../../backend/services/deployQueue.ts#L45-L66) `initDeployQueue` | Au démarrage : `queued`/`pending`/`running` → `interrupted` | Ne touche pas `success` + `verifying = 1` : **verrou permanent** de la stack (index 0012). Un job `running` dont le PUT est déjà parti est déclaré interrompu (faux échec possible) |
| [70-78](../../backend/services/deployQueue.ts#L70-L78) `isActiveJob` | Actif = `queued/pending/running` ou `success` + `verifying = 1` | Même fenêtre que l'index unique `idx_one_active_job_per_stack` (migration 0012) |
| [140-161](../../backend/services/deployQueue.ts#L140-L161) `getJobStatus` | `{ status, updatedAt, deadlineAt = started_at + DEPLOY_TIMEOUT_SECONDS }` | Aucun code d'erreur renvoyé : le frontend ne peut pas distinguer E018 / E019 d'un échec Portainer |
| [195-201](../../backend/services/deployQueue.ts#L195-L201) | Pas de créneau : nouvel essai dans 5 s (récursion par `launchJob`) | Sans état persisté entre deux essais |
| [223-241](../../backend/services/deployQueue.ts#L223-L241) | Défense en profondeur : blocage Portainer, identité, exclusion (E020), build local (E021) | Bon, à garder |
| [246-256](../../backend/services/deployQueue.ts#L246-L256) | Instantané avant : `getStacksForEnvironment`, `digestBefore` = premier service | Pas d'`Id` de conteneur relevé ; un seul digest gardé pour l'historique |
| [258](../../backend/services/deployQueue.ts#L258) | `redeployStack(stackId, environmentId)` | Voir §2.2 |
| [260-277](../../backend/services/deployQueue.ts#L260-L277) | **`status: 'success'` dès le retour du PUT**, `verifying: 1`, historique `success` | **Faux succès sur 2.41+** (le PUT n'a fait qu'accepter) |
| [282](../../backend/services/deployQueue.ts#L282) | ntfy « Stack ancrée » immédiate | Notifie un succès non prouvé |
| [291-297](../../backend/services/deployQueue.ts#L291-L297) | `verifyDigestsAfterDeploy` lancé sans attente | Son résultat ne change jamais le statut du job |
| [298-326](../../backend/services/deployQueue.ts#L298-L326) | Toute exception → `error` | Un délai réseau sur le PUT (undici 300 s, proxy 504) devient un **échec** alors que l'issue est inconnue |
| [338-473](../../backend/services/deployQueue.ts#L338-L473) `verifyDigestsAfterDeploy` | Attente par service, écriture du cache, `cache_stale` au délai (E009) ; `finally` → `verifying: 0` (l. 463-472) | Le `finally` ne s'exécute pas si le processus meurt |
| [475-536](../../backend/services/deployQueue.ts#L475-L536) `pollServicesUntilRedeployed` | Attend, pour **chaque** service, que `ImageManifestDescriptor.digest` change (l. 503) | Attend aussi les services **sans** mise à jour (jusqu'au délai) ; `digest` nul sur un hôte sans containerd image store, donc jamais résolu (E009 systématique sur host-c) |

### 2.2 `backend/services/portainer.ts`

- [429-458](../../backend/services/portainer.ts#L429-L458) `readStackStateForRedeploy` : relit `Env`, `Option.Prune`,
  `GitConfig`, `AutoUpdate` juste avant le PUT (exception documentée : `Env` lu pour être renvoyé tel quel) ;
  erreurs reconstruites sans message d'origine ; E018 (lecture ou forme), E019 (stack Git).
- [463-481](../../backend/services/portainer.ts#L463-L481) `redeployStack` : `GET /file`, relecture d'état,
  `PUT ?endpointId=` avec `{stackFileContent, env, prune, pullImage: true}` ; valeurs d'`Env` passées comme secrets
  à caviarder dans un corps d'erreur.
  - **Aucun délai** (§1.5).
  - **Le corps de la réponse 200 est analysé (`response.json()`, [portainer.ts:145](../../backend/services/portainer.ts#L145)) puis jeté.**
    Ce corps est la stack complète, `Env` compris (`response.TxResponse(w, stack, err)` en 2.39.4, `response.JSON(w, stack)`
    en 2.45.2). Rien n'est journalisé aujourd'hui, mais la future lecture de `Status` doit passer par un schéma
    qui écarte tout le reste (§5).
- [318-377](../../backend/services/portainer.ts#L318-L377) `getStacksForEnvironment` : `DiscoveredService` ne porte
  pas l'`Id` du conteneur (`containers/json` le fournit).

### 2.3 Auto-mise à jour de ShipKeeper (`SHIPKEEPER_STACK_NAME`)

- La spécification interne (§6) décrit un état `pending_restart` (« flush SQLite + persistance état 'pending_restart' … au
  redémarrage → détection pending_restart → résolution + toast »). **Il n'existe pas dans le code** (aucune
  occurrence dans `backend/`, `frontend/src/`, `shared/`). Seuls existent le badge « Cette stack » et la modale
  de confirmation (`isShipKeeper`, [stackView.ts:263](../../backend/services/stackView.ts#L263)).
- **Sur 2.39 (synchrone)** : le PUT recrée le conteneur ShipKeeper **pendant** la requête. Le processus meurt,
  le job reste `running`, et au redémarrage `initDeployQueue` le passe `interrupted`. Historique et notification
  : rien, ou un échec, alors que le hissage a réussi (Portainer valide sa transaction, §1.1).
- **Sur 2.41+ (asynchrone)** : le PUT répond, et le job passe `success` + `verifying = 1` avec ntfy « Stack ancrée »
  (non prouvé). Puis Portainer recrée le conteneur : le processus meurt pendant la vérification, et au redémarrage
  `verifying` reste à 1. **Plus aucun hissage de la stack ShipKeeper n'est possible** (409 `DEPLOY_IN_PROGRESS`)
  sans intervention en base. C'est le point du backlog.
- Le même verrou frappe **toute** stack si ShipKeeper redémarre pendant les 180 s de vérification, sur toute version.

### 2.4 Frontend

- [useJobStatus.ts:14-18](../../frontend/src/hooks/useJobStatus.ts#L14-L18) : interroge toutes les 2 s jusqu'à
  `success`/`error`/`interrupted`.
- [StackCard.tsx:45-81](../../frontend/src/components/dashboard/StackCard.tsx#L45-L81) : toast succès **5 s**, échec
  persistant (« Échec du déploiement de {{name}} », sans cause). Statut illisible : `deploy.statusUnknownToast`,
  **sans le nom de la stack**.
- [StackCard.tsx:83-106](../../frontend/src/components/dashboard/StackCard.tsx#L83-L106) : à `deadlineAt` (180 s),
  affiche « Impossible de suivre le déploiement » **sans relire l'état du serveur**, et oublie le job.
- E018/E019 levés **dans le job** (après la route) finissent en toast d'échec générique (backlog « Toasts »).
  Les refus de la route ont déjà leur message (`HoistRequestError.toastKey`).
- [Toast.tsx:61](../../frontend/src/components/ui/Toast.tsx#L61) : `aria-label="Dismiss"` en dur, hors i18n (écart
  à la règle du projet, à corriger en passant).

---

## 3. Conception

### 3.1 Principe

Le serveur seul établit le résultat, sur **preuves** :
1. **Portainer a terminé avec succès** : 200 synchrone, ou `Status = 1` pour notre déploiement, ou `UpdateDate`
   changé depuis `update_date_before` (synchrone, réponse perdue ; jamais comparé à l'heure de ShipKeeper) ;
2. **les conteneurs dont l'image change tournent sur la nouvelle image** : `Id` différent de l'instantané,
   `ImageID` différent de l'ancien, image égale à l'attendue quand elle est connue (dans la famille de digest de
   l'instantané, ci-dessous), `State = running` à deux relevés successifs espacés de 10 s au moins.

Les deux sont exigés pour `success`. Une preuve d'échec (erreur HTTP venant de Portainer, `Status = 4` avec T0, conteneur mis à
jour arrêté) donne `error`. Sinon, à l'échéance : **`unknown`**.

« Conteneur dont l'image change » : service dont la ligne de cache montre une mise à jour au moment du hissage
(`local ≠ remote`, la règle de `hasUpdate`) : `expects_change = 1` dans l'instantané. Les autres ne sont **pas
attendus** (exigence) et ne prouvent rien : recréés à partir de 2.36, laissés en place avant (§1.3).
Même famille de digests que le tableau de bord (`deploySnapshot.ts`) : `ImageManifestDescriptor` présent → digest du
manifeste local contre `remote_digest` ; absent → `ImageID` contre `remote_config_digest` ; aucune ligne de cache
(image jamais sondée) → pas attendu. **L'image attendue suit la même famille** (`isConfirmedUpdate`,
`deployOutcome.ts`, correctif du banc réel du 2026-12-06, §7.5) : descripteur présent avant le PUT → le
`remote_digest`, comparé à `ImageManifestDescriptor.digest` du conteneur recréé (`expected_manifest_digest`,
migration 0025) ; absent → `remote_config_digest` contre l'`ImageID` (`expected_image_id`). Sous containerd image
store, l'`ImageID` d'un conteneur est le digest du manifeste (image simple) ou de l'**index** (image
multi-architecture), jamais celui de la configuration. Descripteur présent avant le PUT et absent après : pas une
preuve. La ligne est celle de l'image déclarée dans le compose pour une image
orpheline. L'instantané, `put_sent_at` et `update_date_before` sont écrits en **une transaction**, par le crochet
`beforePut` de `redeployStack`, entre la lecture de l'état et l'envoi : si elle échoue, le PUT ne part pas.

### 3.2 Machine d'états du job

```
               ┌─────────┐ créneau libre ┌─────────┐ PUT envoyé ┌───────────┐ Portainer: succès ┌───────────┐ conteneurs prouvés ┌─────────┐
  POST ───────►│ queued  │──────────────►│ running │───────────►│ deploying │──────────────────►│ verifying │───────────────────►│ success │
               └────┬────┘               └────┬────┘            └─────┬─────┘                   └─────┬─────┘                    └─────────┘
                    │ redémarrage             │ refus avant PUT       │ Portainer: échec               │ conteneur mis à jour arrêté
                    ▼ (rien envoyé)           ▼ (E018/E019/E020/      ▼ (500, Status 4, 409)           ▼ (E028)
              ┌─────────────┐                 E021/E025)        ┌─────────┐                      ┌─────────┐
              │ interrupted │             ┌─────────┐           │  error  │                      │  error  │
              └─────────────┘             │  error  │           └─────────┘                      └─────────┘
                                          └─────────┘     échéance sans preuve (deploying ou verifying) ──► unknown (E027 ; E009 pour l'image attendue non observée)
```

| État | Sens | Entrée | Sortie et délai |
|---|---|---|---|
| `queued` | en attente d'un créneau (`MAX_CONCURRENT_DEPLOYS_PER_ENV`) | POST accepté | `running` dès qu'un créneau se libère ; pas de délai (rien n'est envoyé) ; redémarrage → `interrupted` |
| `running` | lectures préalables puis PUT | créneau | refus avant envoi → `error` (code) ; `put_sent_at` écrit **avant** l'envoi → `deploying` |
| `deploying` | PUT envoyé, Portainer travaille | `put_sent_at` | succès Portainer → `verifying` ; échec Portainer → `error` ; **échéance** : synchrone 20 min après `put_sent_at`, asynchrone 16 min (15 min de Portainer + 1) → `unknown` |
| `verifying` | Portainer a réussi ; attente des conteneurs mis à jour | succès Portainer | tous prouvés → `success` ; conteneur mis à jour `exited`/`dead`, ou `restarting` à deux relevés → `error` (E028) ; **échéance** `DEPLOY_TIMEOUT_SECONDS` (180 s) après l'entrée → `unknown` (E009) |
| `success` / `error` / `unknown` / `interrupted` | terminaux | - | notification et historique **une fois** (`notified_at`) |

- `pending` (jamais écrit par le code actuel) est retiré du CHECK à la migration, après vérification qu'aucune ligne
  ne le porte.
- **Limite connue, assumée** : un conteneur qui redémarre en boucle **rapidement** (`restart: always`, plantage en
  moins d'une seconde) peut être relevé `running` aux deux relevés, et un conteneur qui plante après la fenêtre de
  10 s aussi. ShipKeeper ne lit ni `RestartCount` ni `State.StartedAt`, qui n'existent que dans l'inspection
  (`containers/{id}/json`) avec `Config.Env` : **pas d'inspection de conteneur, par choix de sécurité** (§5,
  `docs/dev/security-rules.md`). Le hissage peut alors être déclaré `success` ; la boucle reste visible dans
  Portainer. Le relevé `restarting` attrape les boucles plus lentes (le délai de redémarrage de Docker double à
  chaque échec).
- Fenêtre « hissage en cours » (refus `DEPLOY_IN_PROGRESS`, blocage `deploying` de la vue) =
  `queued | running | deploying | verifying`. La colonne `verifying` disparaît au profit de l'état.
- Relevés : toutes les 3 s en `deploying` asynchrone, toutes les 3 s en `verifying` ; un relevé en échec
  (Portainer injoignable) ne change pas l'état, seule l'échéance tranche.

### 3.3 Détection de fin selon la version

La branche est choisie d'après **la réponse du PUT**, la version détectée (`portainerStatus`) servant de contrôle
croisé (WARN si elles divergent) :

| Réponse du PUT | Branche | Fin |
|---|---|---|
| 200, corps `Status = 3` | **asynchrone** (2.41+) : mémoriser `DeploymentStatus[0].Time` = T0 | relire `GET /api/stacks/{id}` : `Status = 1` et `DeploymentStatus[0].Time = T0` → succès ; `Status = 4` et T0 → échec (E024) ; T0 différent → un autre déploiement est passé → `unknown` (E027) ; `Status = 3` à l'échéance → `unknown` |
| 200, corps sans `Status = 3` | **synchrone** (≤ 2.40) | succès Portainer immédiat |
| 409 | 2.41+ : déploiement déjà en cours **dans Portainer** | `error` (E025), rien n'a été déployé par nous |
| 4xx/5xx **venant de Portainer** (corps JSON au format d'erreur Portainer), quel que soit le code | synchrone : échec du déploiement | `error` (E024) |
| Délai, coupure réseau, erreur HTTP **sans corps Portainer** (502/503/504 d'un proxy, 520/522/524 de Cloudflare, page HTML, corps vide, y compris un 500), réponse illisible | **issue inconnue**, le PUT a pu être traité | **repli** (§3.4) jusqu'à l'échéance |

C'est l'origine de la réponse qui décide, jamais son code seul : un intermédiaire peut répondre 500 ou 52x alors
que Portainer a reçu le PUT et déploie.

**Corps d'erreur Portainer (`fromPortainer`, `backend/lib/portainerHttpError.ts`)**, forme exacte, identique de
2.27.0 à 2.45.2 (`pkg/libhttp/error/error.go`, `writeErrorResponse`, vérifié le 2026-11-16) : en-tête
`Content-Type: application/json` (paramètres ignorés) **et** objet JSON n'ayant que les clés `message` (chaîne non
vide) et `details` (chaîne, facultative : `omitempty`), validé par un schéma Zod strict. Tout le reste vient d'un
intermédiaire : page HTML, texte brut, corps vide, JSON d'une autre forme ou avec une clé de plus, autre
`Content-Type` (`application/problem+json` compris). Vaut pour tous les codes, 401 et 409 compris : un 409 sans corps
Portainer donne une issue inconnue, pas E025. Limite assumée : un intermédiaire qui imiterait exactement cette forme
passerait pour Portainer.

Délai explicite du PUT (D3) : **20 min** (`AbortSignal.timeout`), au-dessus des 15 min de Portainer 2.41+ et de
la plupart des téléchargements sur 2.39 ; la réponse asynchrone arrive en quelques secondes.

### 3.4 Repli prouvé (toutes versions)

Quand le signal Portainer manque (issue du PUT inconnue, `GET /api/stacks/{id}` illisible, reprise après
redémarrage).

Le statut relu de la stack passe **avant** le repli, quelle que soit l'issue du PUT (asynchrone avec ou sans T0,
issue inconnue) :
- **`Status = 3` relu** : un déploiement est en cours dans Portainer, le repli est **suspendu** (ni `UpdateDate`, ni
  conteneurs) : `deploying` jusqu'à l'échéance, puis `unknown` (E027). Seul un 200 synchrone y échappe.
- **`Status = 4` non attribuable** à notre déploiement (T0 inconnu, T0 absent du relevé, PUT sans réponse) :
  `unknown` (E027) **immédiatement**. Ce n'est pas un échec prouvé (peut-être celui d'un autre), et aucun repli ne
  conclut à côté d'un échec signalé ; attendre ne le rendrait pas attribuable. `Status = 4` avec T0 → `error` (E024),
  §3.3.
- `Status = 2` ou absent : pas un signal, le repli s'applique.

1. **Synchrone** : `UpdateDate` relu **différent** de `update_date_before` → succès Portainer prouvé (§1.1).
   **Interdit après un PUT accepté en asynchrone** (200 avec `Status = 3`) : c'est un 2.41+, où `UpdateDate` est
   écrit avant le déploiement. La preuve ne vaut donc qu'après une issue inconnue, et seulement sur un relevé sans
   `DeploymentStatus` (≤ 2.40).
   `update_date_before` est le `UpdateDate` de la lecture `GET /api/stacks/{id}` qui précède déjà le PUT
   (`readStackStateForRedeploy`, aucun appel supplémentaire), persisté avant l'envoi. **On ne compare jamais une
   date de Portainer à une heure de ShipKeeper** : les deux horloges peuvent différer, et une horloge de
   ShipKeeper en retard ferait passer un `UpdateDate` ancien pour « postérieur à l'envoi », soit un faux succès.
   `update_date_before` nul (champ manquant ou illisible au relevé) : cette preuve est **désactivée** pour le job,
   jamais acquise, quel que soit le `UpdateDate` relu ensuite ; on passe au point 2.
2. **Toutes versions, critère unique** : relevé des conteneurs du projet (`containers/json?all=true`, label
   `com.docker.compose.project`). **Seuls les services `expects_change = 1` comptent** : chacun doit avoir un
   conteneur au nouvel `Id` (≠ `container_id_before`) **et** au nouvel `ImageID` (≠ `image_id_before`), sur
   **l'image attendue** quand elle est connue : descripteur égal à `expected_manifest_digest` (famille du
   manifeste), sinon `ImageID` égal à `expected_image_id` (§3.1). **De plus, tous les services de l'instantané**, mis à jour
   ou non, doivent avoir un conteneur **présent et `running`** (les services non mis à jour peuvent garder leur
   `Id`). Quand tout cela est vrai, Portainer a fini le `up` : on passe au contrôle de `verifying`. Cas d'école :
   le service mis à jour est recréé, mais un autre service reste `created` ou `exited` (port déjà pris) : le `up`
   n'a pas abouti, **pas de preuve**. Règles :
   - pour les services `expects_change = 0`, seule la présence en `running` compte : qu'ils soient recréés (2.36+)
     ou non (2.27 à 2.35) est indifférent ; leur `outcome` (`recreated` / `not_recreated`) est informatif, jamais
     une preuve ;
   - **aucun service `expects_change = 1`** (cache sans mise à jour connue) : les conteneurs ne prouvent rien,
     seuls le point 1 ou le statut Portainer (2.41+) peuvent conclure ; la vérification n'attend alors rien
     (`success`), **à condition que l'instantané ne soit pas vide** ;
   - **instantané vide** (aucun conteneur de la stack relevé avant le PUT : stack absente du relevé, nom de projet
     compose différent du nom Portainer) : rien ne peut prouver la seconde condition du §3.1, et attendre n'y
     changerait rien. `unknown` (E009) dès l'entrée en `verifying`, **même si Portainer a réussi** (décision du
     2026-11-20, revue de 3c, constat a1) ;
   - **conteneurs absents** (`Down` de la stack après un `up` en échec en 2.27, §1.3 ; ou pas encore recréés) :
     aucune preuve, ni de succès ni d'échec ; `unknown` à l'échéance ;
   - image différente de l'attendue connue, dans sa famille (image republiée entre le sondage et le hissage) :
     pas une preuve.
3. Aucune preuve à l'échéance de `deploying` → `unknown` (E027).

Le repli ne déclare jamais un **échec** sur une absence de signal : un échec exige un signal positif (500,
`Status = 4`, conteneur mis à jour arrêté). Une disparition de conteneurs n'en est pas un.

Limite connue : un autre acteur (utilisateur dans Portainer) qui redéploie la stack au même moment peut produire
les mêmes observations. Sur 2.41+, T0 le détecte ; sur 2.39, `UpdatedBy` n'est pas comparable (on ne lit jamais
l'utilisateur de la clé) : le risque est accepté et documenté.

### 3.5 Redémarrage de ShipKeeper en plein job

`initDeployQueue` devient une **reprise** :

| État persisté | Action au démarrage |
|---|---|
| `queued`, ou `running` sans `put_sent_at` | `interrupted` (rien n'a été envoyé), historique et notification « interrompu, rien envoyé » |
| `running` avec `put_sent_at`, `deploying`, `verifying` | **reprise de l'observation** avec l'instantané persisté (`deploy_job_services`) et T0, échéances recalculées depuis `put_sent_at` / l'entrée en `verifying`. Échéance déjà dépassée : **une** évaluation des preuves (conteneurs, `UpdateDate`, statut), puis `success` si elles suffisent, sinon `unknown` |
| terminal sans `notified_at` | notification envoyée (une fois) |

**Auto-mise à jour de ShipKeeper** (ce que cela donne) :
- 2.41+ : PUT accepté (`deploying`, T0), conteneur recréé par Portainer, processus tué. Le nouveau processus
  reprend : `Status = 1` + T0 → `verifying` ; le conteneur ShipKeeper a un nouvel `Id` et le nouvel `ImageID` (le
  processus tourne dedans) → `success`, ntfy « Stack ancrée » envoyée **par la nouvelle version**.
- 2.39 : processus tué **pendant** le PUT (`put_sent_at` et `update_date_before` écrits avant). Reprise :
  `UpdateDate` différent de `update_date_before` (Portainer a validé sa transaction, le déploiement n'étant pas
  lié à la requête) + conteneurs → `success`. Si Portainer a
  échoué, aucune preuve de succès et pas de signal d'échec lisible sur 2.39 → `unknown` au bout de l'échéance, jamais
  un faux succès.
- Le toast : la page se recharge avec le nouveau processus ; `GET /api/jobs/:id/status` (job retrouvé par son id,
  gardé en `sessionStorage` côté client) affiche le résultat. C'est l'implémentation réelle du `pending_restart`
  décrit dans la spécification interne, sans état dédié.
- Écritures SQLite avant le PUT : `put_sent_at` et l'instantané sont **validés** (transaction terminée) avant
  l'envoi : un arrêt brutal ne perd pas l'intention.

Le bug du backlog disparaît : il n'y a plus de `verifying` qui ne serait remis à zéro que par un `finally`.

**Livré à l'étape 4** (`initDeployQueue`, `backend/services/deployQueue.ts`) :
- chaque job est repris **en arrière-plan** : une lecture de Portainer (sans délai côté client) ne retarde jamais
  le démarrage ;
- toute fin passe par `finishJob` : statut, résultat par service et historique en **une transaction**, écrite
  seulement si le job est encore actif ; puis la notification, **réservée** en base (`notified_at` écrit si nul)
  avant l'envoi. Un arrêt avant la réservation la laisse au redémarrage ; un arrêt entre la réservation et l'envoi
  la perd : **au plus une** notification, jamais deux ;
- reprise : l'issue du PUT vient de `portainer_mode` / `portainer_deploy_t0` (`sync` : succès Portainer acquis ;
  `async` : T0 ; `unknown` ou NULL : repli), un relevé précède la première décision ; échéance de `deploying`
  depuis `put_sent_at`, de `verifying` depuis `verifying_since` ;
- reprise en `verifying` après son échéance : l'« évaluation unique » dure `RUNNING_CONFIRMATION_SPAN_MS` (10 s),
  la preuve des conteneurs exigeant par définition deux relevés `running` espacés de 10 s (D1) ;
- les services d'avant le PUT ne sont pas conservés en mémoire : reconstitués depuis l'instantané (Id, `ImageID`,
  service compose) et la référence d'image relevée après le redémarrage (le compose n'a pas changé) ; `digest_before`
  est écrit avec `put_sent_at`, avant l'envoi ;
- `interrupted` a sa notification ntfy (« Hissage de [stack] interrompu avant l'envoi : rien n'a été modifié »).

### 3.6 Frontend (exigences déjà décidées)

- **180 s** après le clic (`DEPLOY_TIMEOUT_SECONDS`), le frontend arrête d'attendre, **relit le statut**, et affiche
  l'état réel connu du serveur :
  - terminal → toast correspondant ;
  - `deploying` / `verifying` → toast neutre nommant la stack : « Hissage de {{name}} toujours en cours côté
    serveur : résultat dans les journaux et par notification » ; la carte garde le blocage `deploying` jusqu'à la fin
    réelle (vue serveur).
- Toasts nommant la stack ; succès **6 s**, fermable (bouton déjà présent, `aria-label` à passer par i18n).
- Contrat `GET /api/jobs/:jobId/status` : `{ status, code: string | null, updatedAt, deadlineAt }`, avec `code` =
  E0xx du résultat (jamais `error_message`). `status` ajoute `deploying`, `verifying`, `unknown`.
- Toasts par code : E018, E019 et les nouveaux codes ont un message explicite (§6) ; `unknown` est persistant
  (croix), comme `error`.

**Livré à l'étape 5** :
- durée d'attente transmise par le POST de hissage (`waitSeconds` = `DEPLOY_TIMEOUT_SECONDS`, 200 et 409
  `DEPLOY_IN_PROGRESS`) ; à `clic + waitSeconds`, le statut est relu : terminal → toast du résultat ; actif →
  toast neutre (persistant, fermable), la vue serveur est relue (blocage `deploying` de la carte) et la carte cesse
  d'attendre. `deadlineAt` reste dans le contrat, informatif ;
- reprise après rechargement : `{ jobId, stopWaitingAt }` en `sessionStorage` par stack
  (`frontend/src/lib/hoistSession.ts`), chaque accès protégé par `try/catch`, valeur d'une autre forme ignorée et
  retirée ; retirée à la fin du suivi ;
- codes exposés par l'API : `DEPLOY_RESULT_CODES` (`shared/types.ts`), refus E018 à E021 compris, chacun avec son
  toast ; `interrupted` a le sien ; tous les toasts du hissage (refus du POST compris) nomment la stack ; succès
  6 s ; croix de fermeture au libellé traduit (`actions.close`) ;
- page des journaux : statuts traduits (`logs.status.*`), y compris `deploying`, `verifying`, `unknown` ;
- tests : unitaires (`StackCard`, `LogList`, API) et Playwright (`e2e/hoist.spec.ts` : succès, `unknown`, encore
  en cours à 180 s, rechargement en plein job), frontend réel et API simulée.

### 3.7 Journaux

Trois lignes `info` par job, toujours avec `jobId`, `stackName`, `environmentId`, `actor` :
1. début : `Deploy job started` + mode prévu (`sync`/`async` d'après la version), nombre de services, nombre de
   services dont l'image change ;
2. changements d'état (`deploying`, `verifying`) en `debug`, sauf le passage en repli (`info`, avec la raison) ;
3. fin : `Deploy job finished` + `result` (`success`/`error`/`unknown`/`interrupted`), `code`, `durationMs`
   (depuis `started_at`), `mode` constaté. `error`/`unknown` en `warn` avec le code (E0xx).

Jamais de corps de réponse Portainer en entier, jamais de `Message` de `DeploymentStatus` (D4).

---

## 4. Modèle de données - migration 0024

> Numérotation : B passe avant la V2. B prend **0024** et les codes **E024 à E028** ; le document V2
> (conception V2 de la détection des nouvelles versions, document interne) devra passer à 0025 et E029 à E031 (D9).
> **Mise à jour du 2026-12-06** : les correctifs du banc réel prennent **0025** (`expected_manifest_digest`) et
> **E029** (hissage sans objet) ; la V2 passe donc à **0026** et **E030 à E032**. E026 reste réservé.

`deploy_jobs` (table recréée, à cause du CHECK sur `status`) :

| Colonne | Changement |
|---|---|
| `status` | CHECK `('queued','running','deploying','verifying','success','error','unknown','interrupted')` |
| `verifying` | **supprimée** (remplacée par l'état) ; index `idx_one_active_job_per_stack` recréé sur `status IN ('queued','running','deploying','verifying')` |
| `actor` | nouveau, TEXT NULL : auteur du hissage, pour l'historique écrit par la reprise après redémarrage (étape 4), où l'acteur de la requête n'est plus en mémoire |
| `result_code` | nouveau, TEXT NULL (CHECK `GLOB 'E[0-9][0-9][0-9]'`) : code E0xx du résultat |
| `put_sent_at` | nouveau, DATETIME NULL : écrit et validé **avant** l'envoi du PUT (heure de ShipKeeper : sert aux échéances, **jamais** comparé à une date Portainer) |
| `update_date_before` | nouveau, INTEGER NULL : `UpdateDate` (secondes Unix, horloge de Portainer) relu juste avant le PUT, persisté avec `put_sent_at` ; seule référence de la preuve synchrone (§3.4) |
| `portainer_mode` | nouveau, TEXT CHECK `('sync','async','unknown')` NULL : issue constatée du PUT (`unknown` : délai, coupure, erreur sans corps Portainer) ; NULL tant que le PUT n'a pas répondu ; choisit l'échéance de `deploying` à la reprise |
| `portainer_deploy_t0` | nouveau, INTEGER NULL : `DeploymentStatus[0].Time` (2.41+) |
| `verifying_since` | nouveau, DATETIME NULL : base de l'échéance de `verifying` |
| `notified_at` | nouveau, DATETIME NULL : notification et historique écrits une fois |

Reprise des lignes existantes : `success` + `verifying = 1` → `unknown` (`result_code` E027), puisque leur vérification
n'a jamais abouti, et sa ligne d'historique aussi ; `pending` → `interrupted` ; toute autre ligne copiée telle quelle,
`result_code` NULL (aucun code inventé pour un résultat d'avant B). `notified_at` = `finished_at` (à défaut
`started_at`) pour toute ligne terminale : leur notification est déjà partie, la reprise de l'étape 4 ne la renvoie pas.
La séquence AUTOINCREMENT de `deploy_history` est conservée. Colonnes écartées (justification dans l'en-tête de
0024) : échéances (calculées), version de Portainer (journaux), relevés de `verifying` (mémoire), raison de la décision
(journaux), `updated_at` (dérivé).

Nouvelle table `deploy_job_services` (instantané avant et observation) :

```sql
CREATE TABLE deploy_job_services (
  job_id              TEXT NOT NULL REFERENCES deploy_jobs(id) ON DELETE CASCADE,
  container_name      TEXT NOT NULL,
  compose_service     TEXT,                      -- informatif, le label peut manquer
  container_id_before TEXT NOT NULL,
  image_id_before     TEXT NOT NULL,
  expects_change      INTEGER NOT NULL CHECK (expects_change IN (0, 1)),  -- 1 : image à mettre à jour (attendu)
  expected_image_id   TEXT,                      -- remote_config_digest connu, sinon NULL
  container_id_after  TEXT,
  image_id_after      TEXT,
  outcome             TEXT NOT NULL DEFAULT 'pending'
    CHECK (outcome IN ('pending','updated','recreated','not_recreated','stopped')),
  PRIMARY KEY (job_id, container_name)         -- nom unique sur un hôte Docker, clé d'appariement des relevés
);
```

Migration **0025** (2026-12-06, 0024 étant déjà appliquée en prod) : `deploy_job_services.expected_manifest_digest
TEXT NULL`, le `remote_digest` connu au hissage, écrit seulement si le conteneur avait un `ImageManifestDescriptor`
avant le PUT. Il porte la famille de l'attendu à travers un redémarrage. NULL pour les instantanés antérieurs : règle
d'avant (famille de la config).

`deploy_history.status` : CHECK étendu à `unknown` ; nouvelle colonne `result_code`. Purge : les lignes
`deploy_job_services` suivent leur job (cascade) ; les jobs terminaux suivent la purge existante des journaux.

Règle « migration non déployée » (mémoire) : si 0024 doit évoluer avant tout déploiement, la compléter après lecture
des tables `kysely_migration` connues.

---

## 5. Sécurité

- **`readStackStateForRedeploy` reste le seul lecteur d'`Env`** (exception documentée, inchangée).
- **Réponse du PUT** (stack complète, `Env` compris, sur toutes les versions) : passée à un schéma Zod
  `{ Status: z.number().int().optional(), DeploymentStatus: z.array(z.object({ Status: z.number().int(), Time: z.number().int() })).optional() }`.
  Zod écarte les autres clés ; le corps brut n'est **ni journalisé, ni stocké, ni attaché à une erreur**. Un
  échec d'analyse (`SyntaxError`, qui cite un extrait du corps) est reconstruit sans message d'origine, comme dans
  `readStackStateForRedeploy`.
- **`GET /api/stacks/{id}` de suivi** : même règle, schéma limité à `Status`, `DeploymentStatus[].{Status,Time}`,
  `UpdateDate`. Nouvelle fonction `readStackDeployStatus`, distincte de `readStackStateForRedeploy`, et dont le type
  de retour ne contient pas `Env`.
- **`DeploymentStatus[].Message` non lu** (D4) : le message d'erreur de compose peut citer des valeurs
  interpolées, donc des secrets. La cause se consulte dans Portainer.
- **Aucune inspection de conteneur** (`containers/{id}/json`, qui renvoie `Config.Env`) : seule la liste
  `containers/json` est utilisée. C'est la raison pour laquelle `RestartCount` et `StartedAt` ne sont pas
  exploités.
- Erreurs Portainer non 2xx : corps jamais journalisé ni attaché à l'erreur, seulement lu pour son origine
  (`fromPortainer`, §3.3) ; journal réduit à l'URL, au statut et à l'origine (revue de 3c, 2026-11-20 : le caviardage
  des valeurs d'`Env` connues laissait passer les valeurs interpolées hors `Env` citées par `details`).
- API : `GET /api/jobs/:jobId/status` ne renvoie que l'état et le **code**, jamais `error_message`.
- `deploy_job_services` ne stocke que des noms, des identifiants et des empreintes.
- Toute interaction passe par l'API Portainer ; aucun accès au socket Docker.

---

## 6. Codes d'erreur

| Code | Nouveau / modifié | Cause | Résultat | Toast FR | Toast EN |
|---|---|---|---|---|---|
| **E009** | **modifié** | Portainer a terminé, mais un conteneur à mettre à jour ne tourne pas sur la nouvelle image dans `DEPLOY_TIMEOUT_SECONDS` | `unknown` (avant : `success`) ; entrée de cache `cache_stale` comme aujourd'hui | « Hissage de {{name}} : Portainer a terminé, mais la nouvelle image n'est pas confirmée sur tous les conteneurs. Vérifiez la stack. » | "Hoisting {{name}}: Portainer finished, but the new image is not confirmed on every container. Check the stack." |
| E018 | message frontend ajouté | Lecture de la stack impossible avant le PUT | `error`, rien envoyé | « Hissage de {{name}} annulé : impossible de lire la stack dans Portainer. Rien n'a été envoyé. » | "Hoisting {{name}} cancelled: the stack could not be read from Portainer. Nothing was sent." |
| E019 | message frontend ajouté | Stack déployée depuis Git | `error`, rien envoyé | « Hissage de {{name}} annulé : stack déployée depuis Git. Redéployez-la depuis Portainer. » | "Hoisting {{name}} cancelled: the stack is deployed from Git. Redeploy it from Portainer." |
| **E024** | nouveau | Portainer a signalé l'échec du déploiement (500 synchrone, ou `Status = 4` en 2.41+) | `error` | « Échec du hissage de {{name}} : Portainer signale une erreur de déploiement. Détail dans Portainer. » | "Hoisting {{name}} failed: Portainer reports a deployment error. See Portainer for details." |
| **E025** | nouveau | 409 : un déploiement de la stack est déjà en cours dans Portainer (2.41+) | `error`, rien déployé par ShipKeeper | « Hissage de {{name}} refusé : un déploiement est déjà en cours dans Portainer. Réessayez après sa fin. » | "Hoisting {{name}} refused: a deployment is already running in Portainer. Try again once it ends." |
| **E026** | réservé, non utilisé | (laissé libre pour un éventuel refus de version si D2 change) | - | - | - |
| **E027** | nouveau | Résultat impossible à prouver : réponse du PUT perdue sans preuve ensuite, statut resté « en cours », autre déploiement passé entre-temps, Portainer injoignable pendant le suivi | `unknown` | « Hissage de {{name}} : résultat inconnu. Vérifiez la stack dans Portainer. » | "Hoisting {{name}}: result unknown. Check the stack in Portainer." |
| **E028** | nouveau | Après le déploiement, un conteneur mis à jour est arrêté ou redémarre en boucle | `error` | « Échec du hissage de {{name}} : un conteneur mis à jour s'est arrêté. » | "Hoisting {{name}} failed: an updated container stopped." |
| **E029** | nouveau (2026-12-06) | Hissage sans objet : la vue serveur de la stack (celle de `GET /api/stacks`, recalculée à la requête) n'a aucune mise à jour à appliquer | 409 `NOTHING_TO_HOIST`, aucun job, aucun PUT ; liste des stacks relue | « Hissage de {{name}} refusé : aucune mise à jour à appliquer. Rien n'a été envoyé. » | "Hoisting {{name}} refused: no update to apply. Nothing was sent." |
| succès | toast modifié | - | `success` | « {{name}} ancrée avec succès » (6 s) | "{{name}} anchored successfully" (6 s) |
| en cours à 180 s | nouveau toast neutre | - | état serveur `deploying`/`verifying` | « Hissage de {{name}} toujours en cours côté serveur : résultat dans les journaux et par notification. » | "Hoisting {{name}} still running on the server: result in the logs and by notification." |
| interrompu | toast modifié | redémarrage avant envoi | `interrupted` | « Hissage de {{name}} interrompu avant l'envoi : rien n'a été modifié. » | "Hoisting {{name}} interrupted before sending: nothing was changed." |

Sans tiret long (test `noLongDashes`). Nouvelle notification ntfy « Résultat inconnu pour [stack] » / « Unknown result
for [stack] » (en plus de « Stack ancrée » et « Échec »).

---

## 7. Tester en conditions réelles sans toucher la prod (question 2)

**Retenu (D7) : une VM jetable sur host-c.** L'option « Portainer de test sur host-a avec Docker-in-Docker »
est refusée : pas de conteneur `--privileged` sur la machine de prod. Le mainteneur exécute tout ; rien de ce qui suit
n'est lancé par Claude.

Couverture (D7 revue) :

| Version | Scénarios |
|---|---|
| **2.45.4** (LTS de la prod depuis le 2026-12-03, asynchrone) | R1 à R10 |
| **2.39.4** (LTS précédente, synchrone, non-régression : seul banc du chemin synchrone, la prod n'y est plus) | R1, R2, R5, R6, R10 |
| **2.27.0** (minimum pris en charge) | R1 |

Les sorties attendues décrivent le comportement **visé** (étapes 3 à 5 implémentées). Les scénarios se jouent entre
l'étape 5 et la fusion. `job.sh` lit des colonnes créées par la migration 0024.

**Matrice réelle (2026-12-06).** Le banc a tourné sur une VM jetable **test-vm** (Debian 13 amd64, Docker 29.10.1 en
**containerd image store**, réseau local filtré), pas sur host-c, et Claude l'a exécuté. Joués : **2.45.4** R1, R2, R3,
R5 (cas A et B) ; **2.39.4** R1, R2. Non joués : R4, R6 à R10 sur 2.45.4, R5, R6 et R10 sur 2.39.4, tout 2.27.0.
Image factice sur un registre public anonyme (ttl.sh, expiration 6 h) au lieu de GHCR, ShipKeeper lancé en
conteneur simple et piloté par l'API de l'interface. Résultats au §7.5.

### 7.1 VM sur host-c

1. **Créer la VM** (sur l'hyperviseur de test) : Debian 12 ou Ubuntu 24.04 serveur, 2 vCPU, 4 Go de RAM,
   disque de 40 Go, réseau `br0` (adresse sur le LAN, notée `VM_IP`). Utilisateur `sk` avec `sudo`, accès SSH par clé.
2. **Docker et outils** (sur la VM) :
   ```bash
   curl -fsSL https://get.docker.com | sudo sh
   sudo usermod -aG docker sk && newgrp docker
   sudo apt-get install -y jq iproute2
   docker version --format '{{.Server.Version}}'          # attendu : 29.x ou plus
   docker info --format '{{range .DriverStatus}}{{.}} {{end}}'
   # « driver-type io.containerd.snapshotter.v1 » = containerd image store (chemin ImageManifestDescriptor) ;
   # sinon overlay2 (chemin du repli par ImageID, comme host-c) : les deux sont valables, noter lequel.
   ```
3. **Dossier de test, hors dépôt** : `mkdir -m 700 ~/sk-test`. Tous les fichiers ci-dessous y vivent ; aucun
   n'entre dans le dépôt.
4. **`~/sk-test/env.sh`** (droits 600) :
   ```bash
   export GH='<compte-ou-organisation-github>'   # propriétaire des paquets GHCR de test
   export PT_URL='http://localhost:9000'          # Portainer de test vu depuis la VM
   export PT_ADMIN_PASS='<mot de passe de test, propre à la VM>'
   export V="$(cat ~/sk-test/current 2>/dev/null || true)"   # version de Portainer en cours
   export PT_KEY="$(cat ~/sk-test/pt_key_$V 2>/dev/null || true)"
   ```

### 7.2 Image de test et image ShipKeeper sur GHCR (sur le poste du mainteneur)

- **Jeton** : *personal access token (classic)* GitHub, portée **`write:packages`** seulement (elle inclut
  `read:packages`), sans `repo` ni `delete:packages`, expiration 30 jours. GHCR n'accepte pas les jetons à grain
  fin pour pousser des paquets.
- **Stockage** : uniquement dans le trousseau macOS, via `docker login ghcr.io -u <compte>` (aide `osxkeychain` de
  Docker Desktop), le jeton étant collé à l'invite. **Jamais** dans le dépôt, un fichier `.env`, l'historique du
  shell, la VM ou ShipKeeper : la VM et ShipKeeper ne tirent que des paquets **publics**, anonymement.
- **Visibilité** : après la première poussée, GitHub → Packages → `sk-hoist-test`, `sk-gone` et
  `shipkeeper-b-test` → Package settings → *Change visibility* → **Public** (ShipKeeper lit le registre
  anonymement, Portainer aussi).
- Révocation du jeton à la fin des essais.

**`push-rev.sh`** (Mac) : publie une nouvelle révision de l'image de test sous le **même tag**, ce qui crée la mise à
jour que HISSER applique.

```bash
#!/usr/bin/env bash
# usage : GH=<compte> ./push-rev.sh [--crash] [--big] [--name sk-hoist-test]
set -euo pipefail
: "${GH:?GH manquant}"; CRASH=0; BIG=0; NAME=sk-hoist-test
while [ $# -gt 0 ]; do case "$1" in --crash) CRASH=1;; --big) BIG=1;; --name) NAME="$2"; shift;; esac; shift; done
D="$(mktemp -d)"
cat > "$D/Dockerfile" <<'DOCKERFILE'
FROM busybox:1.36
ARG REV CRASH=0 BIG=0
ENV CRASH=$CRASH
LABEL org.opencontainers.image.revision=$REV
RUN if [ "$BIG" = 1 ]; then head -c 150000000 /dev/urandom > /big; fi
CMD ["sh", "-c", "if [ \"$CRASH\" = 1 ]; then exit 1; fi; exec sleep 2147483647"]
DOCKERFILE
docker buildx build --platform linux/amd64 --provenance=false \
  --build-arg REV="$(date +%s)" --build-arg CRASH="$CRASH" --build-arg BIG="$BIG" \
  -t "ghcr.io/$GH/$NAME:latest" --push "$D"
```
Sortie attendue : se termine par `pushing manifest for ghcr.io/<compte>/sk-hoist-test:latest … done`.

**Image ShipKeeper de test** (pour R6), depuis la branche, sur le Mac :
```bash
docker buildx build --platform linux/amd64 --provenance=false --build-arg SK_REV="$(date +%s)" \
  -t "ghcr.io/$GH/shipkeeper-b-test:latest" --push .
```
`SK_REV` n'existe pas dans le `Dockerfile` ; le relancer après un `touch` d'un fichier de `backend/` suffit à
produire une nouvelle image (nouvelle couche). Sortie attendue : `pushing manifest … done`.

### 7.3 Scripts de la VM

**`pt-up.sh <version>`** : un Portainer de test propre par version (volume dédié), sur le socket Docker **de la VM**.
```bash
#!/usr/bin/env bash
set -euo pipefail
source ~/sk-test/env.sh
V="$1"
docker network inspect sk-net >/dev/null 2>&1 || docker network create sk-net >/dev/null
docker rm -f pt >/dev/null 2>&1 || true
# Stacks de test de la version précédente (projets sk-*) : supprimées, Portainer change de base
docker ps -aq | xargs -r docker inspect -f '{{.Id}} {{index .Config.Labels "com.docker.compose.project"}}' \
  | awk '$2 ~ /^sk-/ {print $1}' | xargs -r docker rm -f >/dev/null
docker run -d --name pt --network sk-net -p 9000:9000 \
  -v /var/run/docker.sock:/var/run/docker.sock -v "pt_$V:/data" "portainer/portainer-ce:$V" >/dev/null
until curl -sf "$PT_URL/api/system/status" >/dev/null; do sleep 2; done
sleep 2
# Jeton d'installation exigé par admin/init (en-tête X-Setup-Token), constaté en 2.45.4 ET en 2.39.4 : lu dans les
# journaux de Portainer (setup_token=…), jamais affiché. 2.39.4 colore la ligne : codes ANSI retirés d'abord.
PT_SETUP="$(docker logs pt 2>&1 | sed 's/\x1b\[[0-9;]*m//g' | sed -n 's/.*setup_token=\([A-Za-z0-9_-]*\).*/\1/p' | tail -1)"
curl -s -o /dev/null -w "admin/init HTTP %{http_code}\n" -X POST "$PT_URL/api/users/admin/init" \
  -H 'Content-Type: application/json' -H "X-Setup-Token: $PT_SETUP" \
  -d "$(jq -n --arg p "$PT_ADMIN_PASS" '{Username:"admin", Password:$p}')"
JWT="$(curl -s -X POST "$PT_URL/api/auth" -H 'Content-Type: application/json' \
  -d "$(jq -n --arg p "$PT_ADMIN_PASS" '{username:"admin", password:$p}')" | jq -r .jwt)"
curl -s -X POST "$PT_URL/api/endpoints" -H "Authorization: Bearer $JWT" \
  -F Name=local -F EndpointCreationType=1 | jq -c '{Id, Name}'
umask 077
curl -s -X POST "$PT_URL/api/users/1/tokens" -H "Authorization: Bearer $JWT" -H 'Content-Type: application/json' \
  -d "$(jq -n --arg p "$PT_ADMIN_PASS" '{description:"sk-test", password:$p}')" | jq -r .rawAPIKey > "$HOME/sk-test/pt_key_$V"
echo "$V" > ~/sk-test/current
curl -s "$PT_URL/api/system/status" | jq -r .Version
```
Sortie attendue : `admin/init HTTP 200`, `{"Id":1,"Name":"local"}` puis la version (`2.45.4`). Sans l'en-tête
`X-Setup-Token`, admin/init répond « Invalid or missing setup token » (2.45.4) ou 403 (2.39.4). La clé ne s'affiche pas. Si
`rawAPIKey` est vide (forme de l'API de jetons différente selon la version), créer la clé dans l'interface
(`http://VM_IP:9000` → My account → Access tokens) et la coller dans `~/sk-test/pt_key_<version>`. Sur un volume
déjà initialisé, supprimer d'abord le volume (`docker volume rm pt_<version>`).

**`stack.sh <nom> <fichier-compose> [env-json]`** : crée une stack dans le Portainer de test.
```bash
#!/usr/bin/env bash
set -euo pipefail
source ~/sk-test/env.sh
sed "s/__GH__/$GH/g" "$2" > /tmp/sk-stack.yml
curl -s -X POST "$PT_URL/api/stacks/create/standalone/string?endpointId=1" \
  -H "X-API-Key: $PT_KEY" -H 'Content-Type: application/json' \
  -d "$(jq -n --arg n "$1" --rawfile f /tmp/sk-stack.yml --argjson e "${3:-[]}" '{name:$n, stackFileContent:$f, env:$e}')" \
  | jq -c '{Id, Name, Status}'
```
Sortie attendue : `{"Id":<n>,"Name":"sk-r1","Status":1}`.

**`observe.sh <projet>`** : conteneurs du projet, sans aucune variable d'environnement.
```bash
#!/usr/bin/env bash
docker ps -aq --filter "label=com.docker.compose.project=$1" | xargs -r docker inspect -f \
  '{{index .Config.Labels "com.docker.compose.service"}} id={{printf "%.12s" .Id}} image={{printf "%.19s" .Image}} state={{.State.Status}} restarts={{.RestartCount}}'
```

**`pt-stack.sh <id>`** : statut de la stack dans Portainer, **sans `Env`** (filtré par `jq` avant tout affichage).
```bash
#!/usr/bin/env bash
source ~/sk-test/env.sh
curl -s "$PT_URL/api/stacks/$1" -H "X-API-Key: $PT_KEY" \
  | jq -c '{Status, UpdateDate, DeploymentStatus: [(.DeploymentStatus // [])[] | {Status, Time}]}'
```

**`pt-state.sh <id>`** (R10) : empreinte de l'état que le PUT remplace, **sans afficher aucune valeur**.
```bash
#!/usr/bin/env bash
source ~/sk-test/env.sh
J="$(curl -s "$PT_URL/api/stacks/$1" -H "X-API-Key: $PT_KEY")"
echo "env_count=$(jq '(.Env // []) | length' <<<"$J") env_sha=$(jq -cS '.Env' <<<"$J" | sha256sum | cut -c1-16)" \
  "prune=$(jq '.Option.Prune // false' <<<"$J") git=$(jq '.GitConfig != null' <<<"$J") autoupdate=$(jq '.AutoUpdate != null' <<<"$J")"
```

**`job.sh`** : dernier job du ShipKeeper de test (lecture seule) et ses deux lignes de journal.
```bash
#!/usr/bin/env bash
C="$(docker ps -qf label=com.docker.compose.project=sk-shipkeeper)"
docker exec -w /app "$C" node -e 'const D=require("better-sqlite3");const db=new D("/app/data/shipkeeper.db",{readonly:true,fileMustExist:true});console.log(JSON.stringify(db.prepare("SELECT stack_name,status,result_code,portainer_mode,started_at,finished_at,notified_at FROM deploy_jobs ORDER BY started_at DESC LIMIT 1").get()));db.close()'
docker logs "$C" 2>&1 | grep -E 'Deploy job (started|finished)' | tail -2
```

**`sk-shipkeeper.yml`** : le ShipKeeper de test, déployé **comme stack du Portainer de test** (nécessaire à R6).
```yaml
services:
  shipkeeper:
    image: ghcr.io/__GH__/shipkeeper-b-test:latest
    restart: unless-stopped
    ports: ["3456:3000"]
    volumes: ["sk_data:/app/data"]
    networks: [sk-net]
    environment:
      - PORTAINER_URL=http://pt:9000
      - PORTAINER_API_KEY=${PORTAINER_API_KEY}
      - SHIPKEEPER_STACK_NAME=sk-shipkeeper
      - EXCLUDED_STACKS=sk-none
      - AUTH_SECRET=${AUTH_SECRET}
      - DEPLOY_TIMEOUT_SECONDS=180
      - CRON_SCHEDULE=0 0 1 1 *
networks: { sk-net: { external: true } }
volumes: { sk_data: {} }
```
Mise en place, après `pt-up.sh` :
```bash
source ~/sk-test/env.sh
./stack.sh sk-shipkeeper sk-shipkeeper.yml \
  "$(jq -n --arg k "$PT_KEY" --arg s "$(openssl rand -hex 64)" '[{name:"PORTAINER_API_KEY",value:$k},{name:"AUTH_SECRET",value:$s}]')"
```
Puis création du compte admin de test par le lien du jeton d'installation, **jamais par la racine** :
```bash
docker logs "$(docker ps -qf label=com.docker.compose.project=sk-shipkeeper)" 2>&1 | grep -o 'Token: [0-9a-f]*' | tail -1
```
ouvrir `http://VM_IP:3456/setup?token=<jeton>` (le jeton expire après 15 min ; au-delà, redémarrer le conteneur
pour en obtenir un nouveau), puis SONDER. Avant le correctif `fix/setup-token`, ouvrir la racine
(`http://VM_IP:3456/?token=…`) perd le jeton à la redirection vers `/setup` : le formulaire envoie un jeton vide (400).
Les secrets de test ne vivent que dans le
Portainer de test (`Env` de la stack) ; `pt-state.sh` n'en affiche qu'une empreinte.

**Composes de test** (`__GH__` remplacé par `stack.sh`) :

`r1.yml`
```yaml
services:
  app:  { image: ghcr.io/__GH__/sk-hoist-test:latest }
  side: { image: busybox:1.36, command: ["sleep", "2147483647"] }
```
`r2.yml`
```yaml
services:
  app:  { image: ghcr.io/__GH__/sk-hoist-test:latest }
  gone: { image: ghcr.io/__GH__/sk-gone:latest }
```
`r3.yml`
```yaml
services:
  app: { image: ghcr.io/__GH__/sk-hoist-test:latest, restart: "no" }
```

### 7.4 Scénarios

Convention : « HISSER » et « SONDER » se font dans l'interface du ShipKeeper de test ; `<id>` est l'`Id` renvoyé
par `stack.sh`. Avant chaque scénario : `./pt-state.sh <id>` (noté), après : `./pt-state.sh <id>` (R10).

**R1 - un service sur deux mis à jour** (2.45.4, 2.39.4, 2.27.0)
```bash
./stack.sh sk-r1 r1.yml ; ./observe.sh sk-r1           # noter id= et image= des deux services
# Mac : GH=<compte> ./push-rev.sh
# SONDER, puis HISSER sur sk-r1 ; pendant le hissage (2.45.4) :
for i in $(seq 20); do ./pt-stack.sh <id>; sleep 1; done
./observe.sh sk-r1 ; ./job.sh
```
Attendu : sur 2.45.4, `"Status":3` puis `"Status":1`, avec `DeploymentStatus` `[{3,T0},{1,…}]` ; sur 2.39.4 et
2.27.0, `Status` reste 1. `app` : nouvel `id`, nouvelle `image`, `state=running`. `side` : **même** `image` ;
nouvel `id` sur 2.45.4 et 2.39.4 (recréé, non attendu), **même** `id` sur 2.27.0 (non recréé, §1.3) ; ignoré dans les
deux cas. `job.sh` : `"status":"success","result_code":null`, `portainer_mode` `async`
(2.45.4) ou `sync`. Journal : `Deploy job started` puis `Deploy job finished` avec `result: success` et
`durationMs`. Toast « sk-r1 ancrée avec succès » pendant 6 s.

**R2 - échec du déploiement** (2.45.4, 2.39.4)
```bash
# Mac : GH=<compte> ./push-rev.sh --name sk-gone ; rendre sk-gone public
./stack.sh sk-r2 r2.yml
# GitHub : sk-gone → visibilité Private (le pull anonyme de Portainer échouera)
# Mac : GH=<compte> ./push-rev.sh                 (nouvelle révision d'app)
# SONDER, HISSER sur sk-r2
./pt-stack.sh <id> ; ./job.sh
```
Attendu : 2.45.4 `"Status":4` ; 2.39.4 `Status` 1 et PUT en 500. `job.sh` : `"status":"error","result_code":"E024"`.
Toast « Échec du hissage de sk-r2 : Portainer signale une erreur de déploiement. Détail dans Portainer. »
Remettre `sk-gone` public ensuite.

**R3 - conteneur mis à jour qui s'arrête** (2.45.4)
```bash
./stack.sh sk-r3 r3.yml
# Mac : GH=<compte> ./push-rev.sh --crash
# SONDER, HISSER sur sk-r3
./observe.sh sk-r3 ; ./job.sh
```
Attendu : `app … state=exited` ; `"status":"error","result_code":"E028"` ; toast « Échec du hissage de sk-r3 :
un conteneur mis à jour s'est arrêté. »

**R4 - téléchargement long** (2.45.4)
```bash
IF="$(ip route show default | awk '{print $5}')"
sudo tc qdisc add dev "$IF" root tbf rate 2mbit burst 32kbit latency 400ms
# Mac : GH=<compte> ./push-rev.sh --big            (≈ 150 Mo, soit ≈ 10 min à 2 Mbit/s)
# SONDER, HISSER sur sk-r1 ; à 180 s, le frontend s'arrête d'attendre
./job.sh                                           # pendant : "status":"deploying"
sudo tc qdisc del dev "$IF" root                   # à la fin
```
Attendu : toast neutre à 180 s « Hissage de sk-r1 toujours en cours côté serveur… » ; plus tard `"status":"success"` et
notification. Aucun `error` dû à un délai de 300 s.

**R5 - redémarrage de ShipKeeper en plein job** (2.45.4, 2.39.4)
```bash
# Bridage de R4 actif, nouvelle révision poussée, SONDER, HISSER sur sk-r1, puis aussitôt :
docker restart "$(docker ps -qf label=com.docker.compose.project=sk-shipkeeper)"
./job.sh
# Recommencer sans bridage en redémarrant pendant "status":"verifying" (vu par ./job.sh en boucle)
```
Attendu, dans les deux cas : après le redémarrage, `"status":"deploying"` ou `"verifying"`, puis `"success"`,
`notified_at` renseigné **une seule fois** (une notification). Sur 2.39.4, le redémarrage pendant le PUT synchrone
mène aussi à `success` (preuve `UpdateDate` changé depuis `update_date_before`).

**R6 - auto-hissage de ShipKeeper** (2.45.4, 2.39.4)
```bash
# Mac : nouvelle image shipkeeper-b-test (7.2) ; SONDER ; carte sk-shipkeeper « Cette stack » ; HISSER + confirmation
# La page se recharge quand le nouveau conteneur répond ; puis :
./observe.sh sk-shipkeeper ; ./job.sh
```
Attendu : nouvel `id` et nouvelle `image` pour `shipkeeper` ; `"status":"success"`, `notified_at` renseigné ; le
toast de résultat s'affiche après rechargement (job retrouvé). Plus de verrou : un second HISSER sur
`sk-shipkeeper` après une nouvelle image est accepté.

**R7 - redémarrage de Portainer pendant le déploiement** (2.45.4)
```bash
# Bridage de R4 actif, révision --big poussée, SONDER, HISSER sur sk-r1 ; dès "Status":3 :
docker restart pt ; sleep 15 ; ./pt-stack.sh <id> ; ./job.sh
```
Attendu : `"Status":4` (« interrupted by server restart », message non affiché par ShipKeeper) ;
`"status":"error","result_code":"E024"`.

**R8 - déploiement déjà en cours dans Portainer** (2.45.4)
```bash
# Bridage de R4 actif, révision --big poussée ; dans l'interface du Portainer de test :
# Stacks → sk-r1 → Editor → « Update the stack » avec « Re-pull image and redeploy » ; puis aussitôt HISSER sur sk-r1
./job.sh
```
Attendu : `"status":"error","result_code":"E025"` ; toast « Hissage de sk-r1 refusé : un déploiement est déjà en
cours dans Portainer. Réessayez après sa fin. »

**R9 - Portainer injoignable pendant le suivi** (2.45.4, environ 17 min)
```bash
# Révision --big poussée, bridage actif, SONDER, HISSER sur sk-r1 ; dès "deploying" :
docker network disconnect sk-net "$(docker ps -qf label=com.docker.compose.project=sk-shipkeeper)"
sleep 1080
docker network connect sk-net "$(docker ps -qf label=com.docker.compose.project=sk-shipkeeper)"
./job.sh
```
Attendu : `"status":"unknown","result_code":"E027"` ; toast « Hissage de sk-r1 : résultat inconnu. Vérifiez la stack
dans Portainer. » ; notification « Résultat inconnu ». Jamais `success`.

**R10 - état de la stack préservé** (après chaque scénario, toutes versions jouées)
```bash
./pt-state.sh <id>
```
Attendu : ligne **identique** à celle relevée avant le scénario (`env_count`, `env_sha`, `prune`, `git`,
`autoupdate`).

**Nettoyage** : `docker rm -f pt` ; `docker volume rm pt_2.45.4 pt_2.39.4 pt_2.27.0` ; supprimer les paquets GHCR
de test ; révoquer le jeton ; supprimer la VM.

### 7.5 Bancs réels du 2026-12-06 (test-vm)

#### Premier banc (code 2f2fc73)

Image factice busybox sans donnée, **manifeste simple** (une seule plateforme), poussée sous un nom aléatoire sur
ttl.sh ; volume Portainer et base ShipKeeper neufs à chaque version ; une variable canari dans l'`Env` de chaque
stack (présente dans la stack, absente des journaux en `debug` et de la base à chaque essai) ; aucun job resté actif ;
un nouveau hissage accepté après chaque essai.

| Essai | Version | Attendu | Obtenu | Verdict |
|---|---|---|---|---|
| R1 | 2.45.4 | `Status` 3 → 1, `success`, async | `Status` 3 → 1, `app` mise à jour et `running`, **`unknown` E009** (`verifying-deadline`) | NON CONFORME |
| R2 | 2.45.4 | PUT parti, `Status` 4, `error` E024 | `put_sent_at` écrit, `Status` 4, `error` E024 | CONFORME |
| R3 | 2.45.4 | `app` `exited`, `error` E028 | `app` `exited` (code 1), `error` E028 | CONFORME |
| R5 A et B | 2.45.4 | reprise après redémarrage, `success`, une seule fin | reprise correcte (`deploying` puis `verifying`), une seule fin, **`unknown` E009** | NON CONFORME |
| R1 | 2.39.4 | `Status` 1, `success`, sync | `UpdateDate` changé, `app` mise à jour, **`unknown` E009** | NON CONFORME |
| R2 | 2.39.4 | PUT en 500, `error` E024 | `error` E024 (`portainer-failed`), `Status` 1 | CONFORME |

**Cause des NON CONFORMES** (déterministe sur cet hôte, quelle que soit la version) : l'image attendue était le
`remote_config_digest`, comparé à l'`ImageID` du conteneur recréé. Sous containerd image store, cet `ImageID` est le
digest du manifeste (relevé : `244915…`, config `8f38…`), jamais celui de la configuration : la confirmation ne pouvait
jamais aboutir. Les relevés simulés des tests avaient tous la forme overlay2 (`ImageID` = config). arr-stack avait
réussi sur host-c, en overlay2 : cohérent. **Correctif** : 7a09916 (famille du manifeste, migration 0025, §3.1).

**Autre correctif** : l'API acceptait un hissage sans objet (R3 relancé : `success` `no-update-expected` alors que
`app` restait arrêté ; R2 avec un cache périmé : `hoistable: false` dans l'interface, hissage accepté par l'API).
Refus serveur 409 E029 : 4565578.

**Constats pour la procédure de retour arrière (T4)**, hors verdict :
- R2 (les deux versions) : l'échec du tirage d'un service laisse les **anciens conteneurs en marche**, mêmes `Id` ;
  mais les tags ont avancé et les anciennes images d'`app` et de `gone` (`image_id_before`) sont **absentes de
  l'hôte** (`No such image`) alors que des conteneurs en tournent encore. Seule l'image inchangée reste adressable ;
- R3 : l'ancien conteneur `app` est **supprimé**, remplacé par le nouveau, arrêté ; son image est absente ;
- sous containerd, un retour arrière par `image_id_before` est donc impossible après un tirage : il faudrait garder
  l'ancienne image sous un tag avant le PUT.

**Écarts de méthode** : réseau local de la VM filtré (nft) et résolveurs publics, la VM résolvant par host-a ;
jeton d'installation de Portainer (§7.3) ; cache d'une heure des digests distants (un SONDER ne voit pas une révision
poussée moins d'une heure après le précédent) : un dépôt neuf par essai, la révision poussée avant le premier SONDER.

**Au backlog** : `portainer_mode` nul après un PUT en erreur (2.39.4) ; `deploy_job_services.outcome` resté `pending`
après un E024 ; cache d'une heure non rafraîchi par le SONDER manuel.

#### Second banc (code c38ff7e, après 7a09916 et 4565578)

Même VM et même cadre ; images factices **multi-architecture** (index amd64 + arm64 avec deux manifestes
d'attestation), comme de vraies images publiques ; un dépôt neuf par essai ; volume Portainer et base ShipKeeper
neufs à chaque version. À chaque essai : canari présent dans l'`Env` de la stack (empreinte inchangée), absent des
journaux en `debug` et de la base ; aucun job resté actif.

| Essai | Version | Attendu | Obtenu | Verdict |
|---|---|---|---|---|
| R1 | 2.45.4 | `Status` 3 → 1, `success`, async | `Status` 3 → 1, `success` (`containers-confirmed`), async, 24,7 s | CONFORME |
| R5 A | 2.45.4 | reprise, `success`, une seule fin | reprise en `deploying`, `success`, une fin, une ligne d'historique | CONFORME |
| R5 B | 2.45.4 | reprise, `success`, une seule fin | reprise en `verifying`, `success`, une fin, une ligne d'historique | CONFORME |
| R3 + second HISSER | 2.45.4 | E028, puis 409 sans PUT | E028 (`updated-container-stopped`), puis 409 E029 ; `UpdateDate` et `DeploymentStatus` inchangés, aucun job | CONFORME |
| R2 + second HISSER | 2.45.4 | E024, puis accepté et E024 | E024 (`Status` 4, `put_sent_at` écrit), vue toujours hissable, second hissage accepté, E024 | CONFORME |
| R1 | 2.39.4 | `Status` 1, `success`, sync | `Status` 1, `UpdateDate` changé, `success` (`containers-confirmed`), sync, 24,6 s | CONFORME |

Digests de R1 (service mis à jour, après le hissage) : l'`ImageID` est le digest de l'**index** (égal aux
`RepoDigests`), `ImageManifestDescriptor.digest` est le manifeste amd64 et égale `remote_digest` (donc
`expected_manifest_digest`), `remote_config_digest` diffère des deux. Relevés en 2.45.4 : `ImageID` `fddbc8…`,
descripteur et `remote_digest` `b5cafc…`, config `834bc7…` ; en 2.39.4 : `657d2d…`, `203317…`, `81e57c…`. Après chaque
succès, un nouveau HISSER sans mise à jour reçoit 409 E029. R5 B montre que la famille relue de la base après un
redémarrage confirme la mise à jour.

Constats T4 identiques au premier banc, avec des images multi-architecture : anciens conteneurs en marche après un
échec de tirage, mais anciennes images absentes de l'hôte ; ancien conteneur supprimé en R3.

---

## 8. Plan de tests

### 8.1 Unitaires (Vitest, `fetch` simulé, `mockReset` dans `beforeEach`)

Relevés de conteneurs des **deux formes** d'hôte (leçon du banc du 2026-12-06) : overlay2 (`ImageID` = digest de
configuration, sans `ImageManifestDescriptor`) et containerd image store (`ImageID` = digest du manifeste, ou de
l'index pour une image multi-architecture, descripteur = manifeste de la plateforme).

Fixtures de réponses Portainer **par version**, construites depuis les structures lues dans le code (§1) puis
remplacées par des captures du Portainer de test (avec `Env` factice) :
- **Branches du PUT** : 200 synchrone (corps 2.39, sans `DeploymentStatus`) ; 200 asynchrone (`Status: 3`,
  `DeploymentStatus: [{Status: 3, Time: T0}]`) ; 409 ; 500 avec corps Portainer ; délai (`AbortSignal`) ;
  coupure ; 500, 502/503/504 et 520/522/524 sans corps Portainer (issue inconnue) ; corps illisible.
- **Asynchrone** : 3 → 1 avec T0 → `verifying` ; 3 → 4 → E024 ; T0 changé → E027 ; 3 jusqu'à l'échéance → E027 ;
  relevé de statut en échec puis rétabli ; `Status: 2` n'est jamais « en cours » ; `Status: 3` relu suspend le repli
  quelle que soit l'issue du PUT ; `Status: 4` sans T0 ou après un PUT sans réponse → E027 immédiat.
- **Synchrone, réponse perdue** : `UpdateDate` différent de `update_date_before` → succès ; inchangé + services
  `expects_change` non recréés → E027 ; `update_date_before` nul → preuve par `UpdateDate` **jamais acquise**, même
  avec un `UpdateDate` relu ensuite différent, seul le relevé des conteneurs décide.
- **Repli par les conteneurs, critère unique (§3.4)**, mêmes fixtures en deux variantes, **2.27 à 2.35** (services
  `expects_change = 0` gardent leur `Id`) et **2.36+** (tous recréés), résultat identique attendu :
  services `expects_change` au nouvel `Id` + nouvel `ImageID` = `expected_image_id` → `verifying` ;
  `expected_image_id` nul : `ImageID` différent suffit ; nouvel `ImageID` ≠ `expected_image_id` connu → pas de
  preuve, E027 à l'échéance ; un seul des services `expects_change` recréé → pas encore de preuve ; services
  `expects_change = 0` recréés ou non → sans effet ; **aucun** service `expects_change` → les conteneurs ne
  concluent jamais (E027 sans `UpdateDate` ni statut) ; **conteneurs absents** (`Down` après un `up` en échec,
  2.27) → ni succès ni `error`, E027 à l'échéance.
- **Horloges** : horloge de ShipKeeper **en retard** sur Portainer (ex. `Date.now()` simulé une heure avant le
  `UpdateDate` de la fixture), `UpdateDate` **inchangé** depuis le relevé → **aucun faux succès** (E027). Ce test
  échoue sur une implémentation qui comparerait `UpdateDate` à `put_sent_at`. Et l'inverse : horloge en avance,
  `UpdateDate` changé → succès.
- **Vérification** : seuls les services `expects_change` attendus ; `ImageID` nouveau = `expected_image_id` ;
  `expected_image_id` nul (pas de cache) : `ImageID` différent suffit ; `exited` → E028 ; `restarting` deux fois →
  E028 ; image attendue non observée à 180 s → `unknown` E009 + `cache_stale` ; hôte sans
  `ImageManifestDescriptor` (digest nul) → succès par `ImageID` (fin de l'E009 systématique sur host-c).
- **Reprise au démarrage** : chaque état × échéance passée ou non ; `queued` → `interrupted` ; `running` sans
  `put_sent_at` → `interrupted` ; avec `put_sent_at` → reprise ; terminal sans `notified_at` → une notification ;
  **aucun job ne reste actif** après `initDeployQueue` (fin du verrou `verifying`).
- **Auto-hissage** : simulation de mort du processus après `put_sent_at` (2.39) et après la réponse (2.41), reprise
  → `success`, notification unique.
- **Limite des boucles rapides** : test documentaire qui fige le comportement (relevés `running`, `running` → `success`)
  pour qu'un changement futur soit volontaire.
- **Sécurité** : la réponse du PUT et le `GET` de suivi contenant un `Env` « canari » → le canari n'apparaît ni dans
  les journaux (capture Pino), ni dans `deploy_jobs`, ni dans `deploy_job_services`, ni dans la réponse
  `GET /api/jobs/:id/status`, ni dans une erreur levée ; `DeploymentStatus[].Message` « canari » idem ; aucun appel
  à `containers/{id}/json`. **Corps JSON illisible** (le `SyntaxError` cite un extrait du corps) sur chaque lecture
  Portainer : canari absent des erreurs, des valeurs retournées et des journaux (fait à l'étape 2,
  `portainer.jsonBody.test.ts`, `portainer.deployTracking.test.ts`).
- **Migration 0024** : base vierge ; copie à 0023 avec des jobs `success` + `verifying = 1` (→ `unknown` E027) et
  `pending` (→ `interrupted`) ; index unique respecté.

### 8.2 Non-régression du hissage sur 2.39

- Tous les tests existants de `deployQueue`, `portainer` (`redeployStack`, E018/E019/E020/E021), `jobs` verts sans
  modification de leurs attentes, sauf celles qui décrivaient le faux succès (à réécrire en le disant dans le
  commit).
- Fixture 2.39.4 : PUT 200 synchrone → `deploying` puis `verifying` immédiat, aucun `GET /api/stacks/{id}` de suivi
  nécessaire ; même payload PUT qu'aujourd'hui (`stackFileContent`, `env`, `prune`, `pullImage: true`), vérifié
  octet par octet.
- Scénarios réels R1, R2, R5, R6, R10 sur 2.39.4 (VM, §7) : **seule couverture réelle du chemin synchrone**. Le
  premier hissage réel prévu sur la prod d'host-a en 2.39.4 n'aura pas lieu : host-a est passé en 2.45.4 LTS
  (réinstallation du 2026-12-03). Le premier hissage réel en prod a été fait en asynchrone (arr-stack, `containers-confirmed`,
  voir les notes internes, session 2026-12-03).

### 8.3 Frontend et E2E

- `useJobStatus` : arrêt à 180 s puis relecture ; états `deploying`/`verifying`/`unknown`.
- `StackCard` : toasts par code (E009, E018, E019, E024, E025, E027, E028), nom de la stack partout, succès 6 s
  fermable, `aria-label` traduit ; reprise après rechargement (job en `sessionStorage`).
- Playwright : HISSER → succès ; HISSER → `unknown` (API simulée) ; rechargement en plein job.

### 8.4 Documents à mettre à jour

- spécification interne §6 (flux backend, états visuels, poll frontend, **remplacement de « Auto-update ShipKeeper /
  pending_restart » par la reprise réelle**), §7 (notification « résultat inconnu »), §10 si besoin.
- `docs/portainer-compatibility.md` : section « Synchrone / asynchrone » complétée (détection de fin, `Status`,
  `UpdateDate`, `--force-recreate`, appels `GET /api/stacks/{id}` de suivi dans la table des endpoints).
- `docs/dev/db-schema.md` (`deploy_jobs`, `deploy_job_services`, `deploy_history`), `docs/dev/api-contracts.md`
  (`GET /api/jobs/:jobId/status`), `docs/dev/security-rules.md` (réponse du PUT et suivi : schémas sans `Env`,
  `Message` non lu, pas d'inspection de conteneur et sa limite : **fait dès la conception**), catalogue d'erreurs et `docs/errors.md` régénéré,
  notes internes en fin de session.
- Mémoire : retirer le point `verifying=1` du backlog une fois livré.

---

## 9. Estimation et découpage

| Étape | Livrable seul ? | Contenu | Commits | Taille (code + tests) |
|---|---|---|---|---|
| 1 | **Oui, tout de suite** (fait) | `fix` : `initDeployQueue` remet `verifying` à 0 sur les jobs `success` dont la vérification a été coupée par le redémarrage, avec un WARN par job ; fin du verrou permanent ; sans migration. Statut et historique inchangés (la sémantique de `success` n'est corrigée qu'à l'étape 3) | 1 | ~120 |
| 2 | Oui (fait) | `fix(portainer)` : délai explicite du PUT ; lecture de `Status`/`DeploymentStatus` dans la réponse par schéma sans `Env` ; `readStackDeployStatus` ; `Id` de conteneur dans `DiscoveredService` ; 409 distingué ; vérification `--force-recreate` en 2.27.0 (absente jusqu'à 2.35, §1.3) ; corps JSON illisible jamais cité (audit de toutes les lectures) | 4 | ~770 (réel) |
| 3 | Oui (comportement corrigé, UI inchangée) | migration 0024 ; machine d'états ; instantané par service et `update_date_before` ; détection synchrone / asynchrone / repli ; vérification par `ImageID` des seuls services mis à jour ; codes E009 modifié, E024, E025, E027, E028 ; journaux début / durée / résultat | 3 | ~1 000 |
| 4 | Oui | reprise au démarrage (dont auto-hissage), notification unique (`notified_at`) | 1 | ~350 |
| 5 | Oui | API `{status, code}` ; frontend : arrêt à 180 s avec état serveur, toasts nommés par code, succès 6 s, `aria-label` i18n, reprise après rechargement | 2 | ~450 |
| 6 | Avec l'étape 5 au plus tard | `docs` : spécification interne, portainer-compatibility, db-schema, api-contracts, security-rules, errors.md | 2 | ~350 lignes de doc |

Total : **environ 11 commits, ~2 700 lignes**, dont plus de la moitié de tests. Les scénarios réels (§7) se font
entre l'étape 5 et la fusion.

---

## 10. Décisions prises (revue du mainteneur, 2026-11-11)

1. **D1 - Définition du succès** : Portainer a réussi **et** chaque conteneur dont l'image change tourne sur la
   nouvelle image (deux relevés `running` à 10 s d'écart). Limite des boucles rapides documentée (§3.2).
2. **D2 - Choix de la branche** : d'après la réponse du PUT (`Status = 3` ou non), la version détectée servant de
   contrôle croisé.
3. **D3 - Délais** : PUT 20 min ; `deploying` asynchrone 16 min ; `verifying` `DEPLOY_TIMEOUT_SECONDS` (180 s) ;
   relevés toutes les 3 s.
4. **D4 - `DeploymentStatus[].Message`** : jamais lu.
5. **D5 - Conteneur mis à jour arrêté** : `error` (E028).
6. **D6 - Image attendue non observée à 180 s** : `unknown` (E009 modifié).
7. **D7 - Banc d'essai** : **VM jetable sur host-c uniquement** ; l'option dind sur host-a est refusée
   (pas de conteneur `--privileged` sur la machine de prod). Couverture : R1 à R10 sur 2.45.2 ; R1, R2, R5, R6,
   R10 sur 2.39.4 ; R1 sur 2.27.0 (§7).
8. **D8 - Étape 1 livrée seule tout de suite** : oui (faite sur cette branche).
9. **D9 - Numérotation** : B prend la migration 0024 et les codes E024 à E028 ; la conception V2 sera renumérotée
   quand elle reprendra, pas maintenant.
10. **D10 - 2.27.0** : recréation forcée vérifiée dans le code à l'étape 2. **Résultat (2026-11-14)** : absente de
    2.27.0 à 2.35.0, présente à partir de 2.36.0 (§1.3). Repli réécrit en critère unique sur les seuls services
    `expects_change` (§3.4), validé par le mainteneur.
11. **D11 - Redéploiement simultané par un tiers sur 2.39** : risque accepté et documenté (§3.4).
12. **D12 - Jobs `queued` au redémarrage** : `interrupted`.

Corrections de revue intégrées : preuve synchrone par `UpdateDate` **changé depuis le relevé d'avant PUT**
(`update_date_before`), jamais comparé à l'heure de ShipKeeper, avec le test d'horloge en retard (§3.4, §4, §8.1) ;
scénarios réduits, scripts et procédures VM / GHCR (§7) ; limite des redémarrages en boucle rapides, dans ce document
et dans `docs/dev/security-rules.md` (§3.2).

---

## Annexe A - Extraits bruts du code Portainer

### A.1 2.39.4 `api/http/handler/stacks/stack_update.go` (synchrone)

```go
	// Deploy the stack
	if err := composeDeploymentConfig.Deploy(); err != nil {
		if rollbackErr := handler.FileService.RollbackStackFile(stackFolder, stack.EntryPoint); rollbackErr != nil {
			log.Warn().Err(rollbackErr).Msg("rollback stack file error")
		}

		return httperror.InternalServerError(err.Error(), err)
	}
```
Ordre dans `updateStackInTx` (numéros relatifs à l'extrait l. 85-190) :
```
76:	if err := handler.updateAndDeployStack(tx, r, stack, endpoint); err != nil {
85:	stack.UpdatedBy = user.Username
86:	stack.UpdateDate = time.Now().Unix()
89:	if err := tx.Stack().Update(stack.ID, stack); err != nil {
```
`deployer.go` (2.39.4) : `d.composeStackManager.Pull(context.TODO(), …)`, `d.composeStackManager.Up(context.TODO(), …)`.
`server.go` (2.39.4) : seul délai, `context.WithTimeout(context.Background(), 30*time.Second)` pour l'arrêt du serveur.

### A.2 2.41.0 `stack_update.go` (asynchrone)

```go
	if stack.Status == portainer.StackStatusDeploying {
		return nil, httperror.Conflict("Unable to update stack", errors.New("Stack deployment is already in progress"))
	}
	…
	stack.UpdatedBy = user.Username
	stack.UpdateDate = time.Now().Unix()
	stackutils.PrepareStackStatusForDeployment(stack)
	…
	go stackDeploy(handler.DataStore, stack.ID, composeDeploymentConfig, gate, postDeploy)
	…
func stackDeploy(…) {
	…
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Minute)
	…
	deployErr := stackDeploymentConfig.Deploy(ctx)
	…
		stackutils.UpdateStackStatusFromDeploymentResult(stack, deployErr)
```

### A.3 `api/stacks/stackutils/stack_status.go` (2.41.0)

```go
func PrepareStackStatusForDeployment(stack *portainer.Stack) {
	stack.DeploymentStartStatus = stack.Status
	stack.Status = portainer.StackStatusDeploying
	stack.DeploymentStatus = []portainer.StackDeploymentStatus{
		{Status: portainer.StackStatusDeploying, Time: time.Now().Unix()},
	}
}

func UpdateStackStatusFromDeploymentResult(stack *portainer.Stack, err error) {
	if err != nil {
		stack.Status = portainer.StackStatusError
		stack.DeploymentStatus = append(stack.DeploymentStatus, portainer.StackDeploymentStatus{
			Status:  portainer.StackStatusError,
			Time:    time.Now().Unix(),
			Message: err.Error(),
		})
		return
	}
	stack.Status = portainer.StackStatusActive
	…
}
```
2.45.2 : identique, plus `const InlineDeployTimeout = time.Minute` (« bounds a synchronous, inline stack deploy »),
utilisé seulement pour `portainer.KubernetesStack` (`stackDeployInline`).

### A.4 `api/portainer.go` (2.41.0)

```go
	_                    StackStatus = iota
	StackStatusActive                // 1 - deployed and running
	StackStatusInactive              // 2 - intentionally stopped
	StackStatusDeploying             // 3 - deployment in progress
	StackStatusError                 // 4 - deployment failed
```
2.39.4 : `_ StackStatus = iota`, `StackStatusActive`, `StackStatusInactive` seulement.

### A.5 `api/cmd/portainer/main.go` (2.41.0)

```go
// recoverStaleDeployingStacks resets any stack that was left in the Deploying state
// (e.g. because the server was restarted mid-deployment) to the Error state so the
// user can retry.
…
		stack.Status = portainer.StackStatusError
		stack.DeploymentStatus = append(stack.DeploymentStatus, portainer.StackDeploymentStatus{
			Status:  portainer.StackStatusError,
			Time:    time.Now().Unix(),
			Message: "Deployment interrupted by server restart",
		})
```

### A.6 Recréation forcée (`--force-recreate`)

```
2.27.0 stack_update.go:216-223  deployments.CreateComposeStackDeploymentConfig(securityContext, stack, endpoint,
                                  handler.DataStore, handler.FileService, handler.StackDeployer,
                                  payload.PullImage,
                                  false)                       ← forceCreate ; idem jusqu'à 2.35.0 (l. 216-223)
2.27.0 deployment_compose_config.go:27  func CreateComposeStackDeploymentConfig(…, deployer StackDeployer, forcePullImage, forceCreate bool)
2.27.0 deployer.go:64-75        if forcePullImage { …Pull… }
                                if err := d.composeStackManager.Up(…, portainer.ComposeUpOptions{…, ForceRecreate: forceRecreate}); err != nil {
                                    d.composeStackManager.Down(context.TODO(), stack, endpoint)
2.27.0 composeplugin.go:145-148 var opts api.UpOptions ; if options.ForceRecreate { opts.Create.Recreate = api.RecreateForce }
docker/compose v2.31.0 pkg/compose/convergence.go:337-340
                                configChanged := actual.Labels[api.ConfigHashLabel] != configHash
                                imageUpdated := actual.Labels[api.ImageDigestLabel] != expected.CustomLabels[api.ImageDigestLabel]
                                if configChanged || imageUpdated { return true, nil }
2.36.0 stack_update.go:240-246  CreateComposeStackDeploymentConfigTx(…, payload.RepullImageAndRedeploy, payload.RepullImageAndRedeploy)
2.39.4 stack_update.go:240-246  CreateComposeStackDeploymentConfigTx(tx, securityContext, stack, endpoint,
                                  handler.FileService, handler.StackDeployer,
                                  payload.RepullImageAndRedeploy, payload.RepullImageAndRedeploy)
2.41.0 stack_update.go:254-261  … payload.Prune, payload.RepullImageAndRedeploy, payload.RepullImageAndRedeploy)
2.45.2 stack_update.go:296-303  … payload.Prune, payload.RepullImageAndRedeploy, payload.RepullImageAndRedeploy)
toutes : payload.RepullImageAndRedeploy = payload.RepullImageAndRedeploy || payload.PullImage
2.41.0 deployer.go:  if forcePullImage { …Pull… }  …Up(…, ComposeUpOptions{ForceRecreate: forceRecreate, …})
2.41.0 pkg/libstack/compose/composeplugin.go:151  if options.ForceRecreate { opts.Create.Recreate = api.RecreateForce }
```
