# ShipKeeper - Règles de sécurité

## Credentials
- `PORTAINER_API_KEY` : lu dans `services/portainer.ts` uniquement, jamais exporté
- Aucun credential en base de données
- Aucun credential dans les logs (Pino redaction obligatoire)
- Le champ `Env` des réponses Portainer est filtré avant tout traitement - seule exception :
  `readStackStateForRedeploy()` (`backend/services/portainer.ts`) lit l'`Env` d'une stack pour le
  renvoyer tel quel au PUT de redéploiement. Les valeurs restent en mémoire le temps de l'appel :
  jamais loggées (y compris via `describeError` - les erreurs levées sont reconstruites sans
  message ni cause d'origine), jamais en base, jamais renvoyées par une route API.
- **Jamais de corps de réponse d'erreur Portainer (non 2xx) dans un journal ou une erreur** (`portainerRequest`) :
  quelle que soit sa forme (JSON au format Portainer, JSON imbriqué, page HTML d'un intermédiaire), il n'est lu que
  pour établir son origine (`fromPortainer`, `backend/lib/portainerHttpError.ts`). Le `details` d'un échec du PUT
  peut citer la sortie de compose, valeurs interpolées hors `Env` comprises (fichier `.env` de la stack, valeur
  écrite en dur), qu'aucun caviardage ne saurait retirer. Journal : URL, statut, origine ; le détail se lit dans
  Portainer.
- **Jamais de message d'erreur de lecture JSON issu d'un corps Portainer** : un JSON invalide lève un
  `SyntaxError` dont le message cite un extrait du corps (liste des stacks et stack : `Env` ; inspection d'image :
  `Config.Env` ; fichier compose ; réponse du PUT). Ce message n'atteint ni une erreur levée (donc ni
  `StacksReadError`, ni `error_message`), ni un journal, ni une valeur retournée. Toute lecture de corps 2xx passe
  par `readJsonBody` (`backend/services/portainer.ts`), qui le remplace par `PORTAINER_INVALID_JSON`, sans
  message ni cause d'origine ; aucun autre `response.json()` vers Portainer. Une coupure réseau pendant la lecture
  (qui ne cite pas le corps) reste propagée telle quelle. Test : `portainer.jsonBody.test.ts` (canari, vrai Pino).
- `DOCKERHUB_USERNAME`/`DOCKERHUB_TOKEN` (`services/registryClients/ociClient.ts`) : envoyés
  uniquement à `https://auth.docker.io/token` exactement (URL analysée, jamais par sous-chaîne) avec
  `service=registry.docker.io`, et seulement quand l'hôte de manifeste est `registry-1.docker.io` -
  le jeton obtenu ne part que vers lui. Le défi d'authentification est écrit par le registre : son
  `realm` et son `scope` ne sont jamais crus (scope calculé localement, `repository:<dépôt>:pull`).
  Aucune redirection suivie sur les requêtes vers les registres (`redirect: 'manual'`, 3xx refusé).

## Écritures vers Portainer
- **Tout appel d'écriture vers Portainer doit préserver l'état existant de la stack.** Avant
  d'ajouter ou de modifier un appel d'écriture, vérifier dans le code source Portainer (pas
  seulement la doc ni un appel « qui marche ») la sémantique de CHAQUE champ envoyé :
  remplacement ou fusion. Tout champ remplacé est relu juste avant l'écriture et renvoyé tel quel.
- Si l'état ne peut pas être relu (erreur réseau, HTTP, forme inattendue), l'écriture n'a pas
  lieu : on ne redéploie jamais à l'aveugle.
- Une écriture qui changerait la nature de la stack (ex. détacher une stack Git de son dépôt)
  est refusée, pas tentée.
- `GitConfig` et `AutoUpdate` contiennent l'URL du dépôt et peuvent contenir un identifiant : seule
  leur présence est exposée, par le booléen `gitManaged`. Jamais copiés, loggés ni renvoyés par l'API.
- L'identité d'une stack hissée vient du `Name` et de l'`EndpointId` relus dans Portainer, jamais de
  la requête du client, dont le schéma strict refuse tout champ : garde des stacks exclues (E020, à
  la route puis au démarrage du job), PUT, vérification post-déploiement, historique, logs et notifications.
- Une écriture dont l'issue est connue d'avance comme un échec n'est pas tentée : un service construit
  localement dont le pull échouerait (E021) est détecté sur le compose relu dans Portainer, à la route
  puis au démarrage du job, jamais sur ce qu'envoie le client.
- Cette vérification couvre toute la plage de versions supportées (version minimale → dernière
  publiée, LTS et STS), sources citées dans `docs/portainer-compatibility.md`.
- Le champ `Config.Env` de la réponse d'inspection d'image (docker/images/{id}/json) n'est jamais parsé ni transmis

## Suivi d'un hissage : pas d'inspection de conteneur
Règles de la conception B (`docs/dev/design-b-deploy-tracking.md`), à respecter par son implémentation (étapes 2 à
5) ; le code actuel n'inspecte déjà aucun conteneur.
- Le suivi d'un hissage n'appelle **jamais**
  `GET /api/endpoints/{id}/docker/containers/{id}/json` : cette inspection renvoie `Config.Env`, donc
  potentiellement des secrets. Seule la liste `containers/json` est lue (`Id`, `ImageID`, `State`, labels).
- **Limite assumée, par choix de sécurité** : sans `RestartCount` ni `State.StartedAt` (présents seulement dans
  l'inspection), un conteneur qui redémarre en boucle rapidement peut être relevé `running` aux deux relevés de la
  vérification, et un conteneur qui plante après la fenêtre de vérification aussi. Le hissage peut alors être
  déclaré réussi ; la boucle reste visible dans Portainer. Lever cette limite par une inspection exigerait un schéma
  qui écarte `Config` avant tout traitement, et une décision explicite.
- La réponse du PUT et la relecture du statut de la stack (`GET /api/stacks/{id}`) contiennent `Env` : elles passent
  par un schéma Zod limité aux champs utiles (`Status`, `DeploymentStatus[].{Status,Time}`, `UpdateDate`), jamais
  journalisées ni stockées brutes. `DeploymentStatus[].Message` n'est pas lu (texte d'erreur compose, qui peut citer
  des valeurs interpolées). `readStackStateForRedeploy` reste le seul lecteur d'`Env`.
- Une date lue dans Portainer (`UpdateDate`) n'est comparée qu'à une autre date lue dans Portainer, jamais à l'heure
  de ShipKeeper : une horloge en retard produirait un faux succès.

## Pino redaction (obligatoire)
Liste unique : `REDACT_PATHS` (`backend/logger.ts`), vérifiée telle quelle par `backend/__tests__/logger.test.ts`.
```typescript
export const REDACT_PATHS = [
  'req.headers["x-api-key"]',
  'req.headers["authorization"]',
  'req.headers["x-proxy-auth-secret"]',
  'req.headers.cookie', 'res.headers["set-cookie"]',
  '*.apiKey', '*.api_key', '*.token', '*.password', '*.secret',
  '*.cookie', '*.cookies', '*.access_token', '*.refresh_token',
  'cookie', 'cookies', 'access_token', 'refresh_token',
]
const logger = pino({ redact: { paths: REDACT_PATHS, censor: '[REDACTED]' } })
```
Aucun journal ne contient aujourd'hui d'en-tête ni de cookie (pas de pino-http) : les chemins des cookies de
session (`access_token`, `refresh_token`) sont une protection préventive. Un joker `*.x` ne couvre qu'un niveau sous
la racine, d'où les mêmes noms listés aussi à la racine.

## Auth
- Hash : scrypt (pas bcrypt, pas md5)
- access_token : JWT 15min, cookie HttpOnly toujours ; Secure conditionnel à
  `EXTERNAL_TLS_ENABLED` (défaut `false` - le cookie n'est PAS marqué Secure par défaut, choix
  volontaire pour ne pas casser un déploiement HTTP direct sans reverse proxy TLS). La même
  variable pilote aussi les en-têtes Helmet `upgrade-insecure-requests` (CSP) et
  `Strict-Transport-Security` (HSTS), désactivés par défaut pour la même raison
  (`backend/middleware/security.ts`). Si `EXTERNAL_TLS_ENABLED` n'est pas explicitement
  renseigné, un WARN de démarrage le signale (`backend/index.ts:43-46`) pour qu'un déploiement
  HTTPS (derrière Caddy ou équivalent) pense à passer `EXTERNAL_TLS_ENABLED=true` plutôt que de
  découvrir le problème via un `Set-Cookie` silencieusement ignoré par le navigateur.
- refresh_token : opaque, 8h, stocké en base **haché** (jamais en clair - même garantie
  que `password_hash`), révocable
- Rôles : admin > operator > viewer

### ✅ Corrigé - mode `AUTH_PROXY_ENABLED` (vérification d'origine)
Quand `AUTH_PROXY_ENABLED=true`, `requireAuth()` (`backend/middleware/auth.ts`) ne fait plus
confiance au header `AUTH_PROXY_HEADER` (défaut `Remote-User`) sans preuve que la requête
provient bien du reverse proxy de confiance. Deux vérifications, dans cet ordre, avant toute
lecture du header username :

1. **Secret partagé, obligatoire** (`AUTH_PROXY_SECRET` ↔ header `X-Proxy-Auth-Secret`,
   comparaison `timingSafeEqual`, longueur min. 32 caractères) - garantie de base, indépendante
   de la topologie réseau. Validé par Zod + post-check conditionnel dans `env.ts` : absent ou
   placeholder `CHANGE_ME_...` alors que `AUTH_PROXY_ENABLED=true` → échec du démarrage
   (`E015`), jamais un fallback silencieux.
2. **Allowlist IP, optionnelle, en ET logique avec le secret** (`AUTH_PROXY_TRUSTED_IPS`, liste
   de CIDR séparés par des virgules) - sur `req.socket.remoteAddress` (jamais `req.ip`/`trust
   proxy`, spoofable via `X-Forwarded-For`). Parsée une seule fois au démarrage (`ipaddr.js`) ;
   toute entrée malformée, ou variable renseignée mais réduite à zéro entrée valide après
   filtrage (ex. `","` seul), fait échouer le démarrage (`E016`) - jamais une allowlist
   partiellement ou totalement vide qui se comporterait comme "non configurée" sans le dire.

Chaque échec (secret invalide, IP hors allowlist, header username absent) répond avec le même
corps générique `{ error: 'Unauthorized' }` - aucune fuite d'information sur laquelle des
vérifications a échoué ; la cause réelle n'est loggée que côté serveur (Pino, `logger.warn`,
jamais le secret en clair - redaction étendue à `req.headers["x-proxy-auth-secret"]`).

**Limite connue, documentée** (`docs/authentication.md`) : `AUTH_PROXY_TRUSTED_IPS` ne peut
whitelister que le dernier saut TCP réel avant ShipKeeper. Si un composant intermédiaire existe
entre le proxy d'authentification et ShipKeeper, c'est l'IP de ce composant qu'il faut
whitelister - aucune détection automatique de topologie multi-sauts, à la charge de
l'administrateur. Le secret partagé reste la garantie de base, valable quelle que soit la
topologie.

Tests : `backend/__tests__/env.test.ts` (validation au boot, `E015`/`E016`, non-régression
`AUTH_PROXY_ENABLED=false`), `backend/__tests__/middleware/auth.test.ts` (secret invalide,
IP hors allowlist, `X-Forwarded-For` forgé ignoré, IPv4-mapped IPv6, allowlist mixte IPv4/IPv6,
`remoteAddress` absent, corps de réponse identique entre causes de rejet),
`backend/__tests__/logger.test.ts` (redaction du secret).

### ⚠️ Findings audit renforcé 2026-07-27 - plans de correction

Cinq findings issus de l'audit d'accès/authentification du 2026-07-27 (perspective attaquant
réseau homelab/entreprise), classés par sévérité décroissante. Statut par finding tenu à jour
ci-dessous au fur et à mesure des fixes (voir chaque section pour le détail).

#### 1. [🟠 ÉLEVÉE, était 🔴 CRITIQUE] Race condition sur le bootstrap admin - `backend/routes/auth.ts`
**Statut : ✅ corrigé.** Deux couches distinctes, qui coexistent délibérément - ne pas en
retirer une comme "redondante" dans un futur audit :

- **Couche 1 - intégrité des données** : `POST /api/auth/setup` englobe désormais
  `INSERT ... ON CONFLICT (key) DO NOTHING` sur `preferences.setup_completed` et la création
  de l'utilisateur admin dans une seule transaction Kysely (`db.transaction().execute()`).
  Si `numInsertedOrUpdatedRows !== 1` (le flag existait déjà), 409 immédiat avant toute
  création d'utilisateur. Protège contre plusieurs admins créés - en défense en profondeur,
  puisque le mutex de connexion unique de Kysely (voir vérification technique ci-dessous)
  rend déjà ce scénario impossible à lui seul.
- **Couche 2 - fenêtre d'exposition** : un token de setup (`crypto.randomBytes(32)`, hex,
  `backend/services/setupToken.ts`) est généré en mémoire uniquement au démarrage si le setup
  n'est pas terminé, loggé une seule fois (niveau INFO, Pino), et exigé dans le body de
  `POST /api/auth/setup`. TTL configurable (`SETUP_TOKEN_TTL_SECONDS`, défaut 900s), comparaison
  `timingSafeEqual` après validation stricte du format hex (`/^[0-9a-f]{64}$/i`) - jamais de
  `Buffer.from()` sur une chaîne non conforme, qui tronquerait silencieusement. Protège contre
  un attaquant réseau qui gagnerait la course d'identité (son admin à lui, pas un second admin)
  avant l'utilisateur légitime - un risque que la couche 1 seule ne couvre pas.

**Pourquoi les deux coexistent** : la couche 1 protège l'intégrité (jamais deux admins), la
couche 2 protège contre la course d'identité (qui devient admin en premier). Un attaquant qui
gagnerait la course sans token bloquerait l'utilisateur légitime avec un 409 alors même que
l'intégrité des données serait respectée - la couche 2 est donc nécessaire indépendamment de
la couche 1.

**Risque initial** (avant fix) : `POST /api/auth/setup` faisait un `SELECT count(*)` puis un
`INSERT` sans transaction ni verrou. Un attaquant réseau qui poll ce endpoint dès le démarrage
du conteneur (avant que l'utilisateur légitime n'ait eu le temps de configurer son compte)
pouvait gagner la course et créer le premier compte `admin` à sa place, ou en créer un second
en parallèle.

**Vérification de la couche connexion (2026-07-27)** : `backend/db/client.ts:74-76` passe
`database: sqlite` - l'instance unique créée en `client.ts:72`, pas une factory - à
`SqliteDialect`. Confirmé dans `node_modules/kysely/dist/cjs/dialect/sqlite/sqlite-driver.js:7-29` :
`SqliteDriver` ne détient qu'**une seule connexion** (`#connection`), protégée par un
`ConnectionMutex` interne (commentaire du driver : *"SQLite only has one single connection.
We use a mutex here to wait until the single connection has been released"*), et
`SingleConnectionProvider.provideConnection()`
(`node_modules/kysely/dist/cjs/driver/single-connection-provider.js:11-22`) fait littéralement
attendre (`while (this.#runningPromise) await ...`) toute transaction déjà en cours avant d'en
démarrer une autre. **Conséquence : deux appels concurrents à `db.transaction().execute()` sur
ce `db` (même process Node, même singleton) sont sérialisés silencieusement par Kysely -
aucune exception `SQLITE_BUSY` ni "transaction already in progress" n'est possible sur ce
chemin.** Il n'y a donc rien à catcher côté driver pour ce scénario précis ; `busy_timeout`
n'a pas d'effet ici car il n'y a jamais deux connexions distinctes en contention sur le même
fichier (ça resterait pertinent si un outil externe - CLI de migration, backup - ouvrait sa
propre connexion `better-sqlite3` pendant que le serveur tourne, mais c'est hors du périmètre
de cette faille).

Tests de non-régression dans `backend/__tests__/routes/auth.test.ts` : sans token → 401 ;
token mauvaise longueur/format → 401 sans crash ; token expiré → 401 ; bon token une fois →
201 ; bon token réutilisé après `setup_completed` → 401 ; `Promise.all` de deux requêtes avec
le même token valide → une 201, une 409, un seul admin en base ; redémarrage simulé → nouveau
token différent, ancien rejeté ; pas de test `SQLITE_BUSY` (chemin confirmé impossible par la
vérification ci-dessus, documenté en commentaire dans le fichier de test plutôt que laissé
comme un trou de couverture apparent).

#### 2. [ÉLEVÉE] Pas de révocation de session au changement de mot de passe/rôle - `backend/routes/admin.ts`
**Statut : ✅ corrigé.** Deux couches distinctes de révocation, qui coexistent délibérément -
un contributeur qui ne voit qu'une des deux doit comprendre que l'autre existe avant de la
retirer comme "redondante" :

- **refresh_token via `user_sessions`** : `PUT /api/admin/users/:id`, quand la requête touche
  `password` ou `role`, révoque toutes les sessions actives de l'utilisateur cible
  (`UPDATE user_sessions SET revoked_at = ... WHERE user_id = ? AND revoked_at IS NULL`).
  Empêche tout renouvellement futur via `POST /api/auth/refresh`.
- **access_token via `credentials_changed_at`** : nouvelle colonne `users.credentials_changed_at`
  (INTEGER, secondes Unix - migration `0013_users_credentials_changed_at.sql`), posée dans la
  même opération. `requireAuth()` (`backend/middleware/auth.ts`) compare la claim `iat` du JWT
  à cette colonne : `iat < credentials_changed_at` → 401, même si la signature et l'expiration
  du token sont valides. **Exception explicite au principe JWT stateless** : un cache en mémoire
  (TTL ~7s, par `user.id`) évite une lecture DB à chaque requête authentifiée, au prix d'une
  fenêtre de quelques secondes où un access_token déjà émis avant le changement reste accepté.

**Pourquoi les deux couches sont nécessaires ensemble** : le check `iat` ne protège que les
access_tokens déjà émis avant le changement (courte durée de vie, 15 min max) ; c'est la
révocation de `user_sessions` qui empêche l'attaquant de s'en refaire un neuf via
`refresh_token` - un nouveau token émis après révocation aurait un `iat` postérieur à
`credentials_changed_at` et passerait le premier check sans problème. D'où l'**atomicité
obligatoire** entre les deux écritures (`db.transaction().execute()` dans `admin.ts`) : une
défaillance partielle entre les deux annulerait l'intérêt du fix sur ce chemin précis.

**Comportement produit assumé** : aucune exception pour l'acteur courant - un admin qui change
son propre mot de passe/rôle se déconnecte lui-même (décision explicite : probablement une
réaction à une suspicion de compromission). Confirmation **UI uniquement**
(`frontend/src/pages/Admin.tsx`, modal bloquante avant le `PUT`) - pas de champ `confirm`
ajouté au contrat API, l'admin a déjà l'autorité RBAC pour cette action.

Tests de non-régression : `backend/__tests__/routes/admin.test.ts` (transaction atomique,
`username` seul ne déclenche rien, auto-modification non exemptée) et
`backend/__tests__/middleware/auth.test.ts` (`iat` avant/après `credentials_changed_at`,
`credentials_changed_at = null` toujours accepté, comportement du cache TTL).

#### 3. [ÉLEVÉE] Pas de ralentissement par compte, seulement un rate-limit par IP - `backend/middleware/rateLimit.ts:3`
**Risque** : `authLimiter` limite les tentatives par IP (10/15min). Un attaquant distribué sur
plusieurs hôtes d'un même LAN homelab (ou IPv6 rotative) peut brute-forcer un compte sans
déclencher de blocage réseau.

**Note de conception (revue le 2026-07-27)** : un lockout dur (compte bloqué N minutes après
X échecs) a été écarté délibérément. Sur la cible réelle de ce projet (solo/petite équipe, un
seul compte admin, pas de support IT pour débloquer un compte à 2h du matin), un lockout dur
donne à n'importe qui sur le LAN une arme de déni de service gratuite contre l'admin unique en
spammant de mauvais mots de passe - un risque pire que celui qu'il corrige. À la place : un
**backoff exponentiel par compte**, qui ralentit le brute-force sans jamais bloquer
totalement l'accès légitime.

**Statut : ✅ corrigé.** `users.failed_login_attempts` / `users.next_attempt_at` (INTEGER
secondes Unix, migration `0014_users_login_backoff.sql`). `POST /api/auth/login` : fast-path
401 générique si `next_attempt_at` est dans le futur, sans vérifier le mot de passe du compte ni
toucher au compteur ou au délai, mais après un `verifyPassword` contre le `dummyHash` (même coût
scrypt que les autres chemins, cf. note ci-dessous) ; sinon vérification
normale (dummyHash conservé pour un username inexistant - cf. note ci-dessous) ; sur échec,
incrément et calcul de `next_attempt_at = now + min(2^(attempts-1), 60)` **dans une transaction
Kysely qui relit `failed_login_attempts`**, pas sur la valeur lue par le SELECT initial du
handler - nécessaire pour une escalade correcte sous tentatives concurrentes (cf.
notes internes, la même garantie de sérialisation que le finding #1). Sur succès,
`failed_login_attempts = 0`, `next_attempt_at = NULL`. Réponse 401 générique dans tous les cas.

**Couche additionnelle non prévue au plan initial - mutex en mémoire par username**
(`backend/services/loginMutex.ts`) : la transaction seule ne fermait pas la fenêtre entre le
`SELECT` initial du handler et l'appel à `verifyPassword` (hors transaction). Un attaquant
distribué pouvait donc obtenir plusieurs essais "gratuits" par round avant que l'incrément
d'aucun d'eux ne soit visible. `withLoginLock(username, fn)` sérialise tout le flux
check-backoff → verifyPassword → update pour un même username (jamais un verrou global -
des comptes différents ne s'attendent jamais). Libération garantie par `finally` (une exception
ne doit jamais laisser un compte verrouillé indéfiniment - sinon DoS ciblé par compte) et purge
de la Map une fois la file vide, perdu au redémarrage (assumé, même nature que le token de
setup du finding #1).

**Note sur le username inexistant et le backoff** : contrairement au libellé initial de
l'audit, un username inexistant continue d'appeler `verifyPassword` contre le `dummyHash` - un
username sans ligne `users` n'a nulle part où stocker `next_attempt_at`, il n'est donc jamais en
backoff. Le skipper réintroduirait l'oracle de timing (énumération de username) que le
`dummyHash` empêche. Les trois chemins 401 doivent rester indistinguables deux à deux : compte
inexistant, mauvais mot de passe, compte en backoff. La paire « inexistant / en backoff » a
longtemps été jugée sans objet, à tort : l'attaquant déclenche lui-même le backoff d'un compte
existant avec un premier mauvais mot de passe. Tant que le fast-path répondait sans scrypt (en
quelques ms, contre ~200 ms), deux mauvais mots de passe coup sur coup suffisaient à savoir si un
username existe. Corrigé en 1.0.2 : le fast-path paie le même scrypt contre le `dummyHash`.
Conséquence : chaque requête de connexion coûte un scrypt, backoff compris, et `authLimiter`
(10 requêtes / 15 min / IP) devient la seule borne de ce coût CPU.

Tests de non-régression (`backend/__tests__/routes/auth.login.test.ts`) : **compte inexistant,
mauvais mot de passe et compte en backoff indistinguables** (vérifié par construction, sans
chronomètre : chacun appelle scrypt exactement une fois avec les mêmes arguments, et statut,
corps et en-têtes hors `Date` sont identiques) ; compte en backoff → 401 même avec le bon mot de
passe, `verifyPassword` appelée une seule fois et contre le `dummyHash`, compteur et délai
inchangés ; escalade correcte du délai sur deux échecs successifs avec backoff
court-circuité entre les deux (isole le calcul dans la transaction du comportement du
fast-path) ; rafale concurrente sur le même compte sans corruption du compteur ; sérialisation
réelle du mutex vérifiée par compteur d'appels concurrents à `verifyPassword` (jamais plus d'un
en vol pour un même username) ; pas de contention croisée entre comptes différents ; libération
du verrou après une exception forcée ; après le délai écoulé, le bon mot de passe fonctionne
normalement - aucun verrou permanent, aucune intervention admin requise.

`loginMutex.ts` : le corps de `withLoginLock` utilise un `try { return await current } finally { ... }`
explicite pour la libération - pas un enchaînement de `.then()` implicite - afin de rester lisible
pour un contributeur externe non familier du pattern de chaînage de promesses ; comportement et
garanties inchangés (libération y compris sur exception, comparaison d'identité avant purge).

#### 4. [MOYENNE] `jwt.verify`/`sign` sans `algorithms` explicite - `backend/services/auth.ts:48`
**Statut : ✅ corrigé.** `generateAccessToken()` passe désormais
`{ algorithm: 'HS256', expiresIn: ttlSeconds }` à `jwt.sign()` et
`verifyAccessToken()` passe `{ algorithms: ['HS256'] }` à `jwt.verify()` -
plus de dépendance au comportement implicite de `jsonwebtoken`. Tests de
non-régression dans `backend/__tests__/services/auth.test.ts` : un token
forgé avec `alg: 'none'` et un token forgé avec `alg: 'HS384'` (même secret)
sont tous deux rejetés par `verifyAccessToken()`.

#### 5. [VÉRIFIÉ - comportement voulu, pas un bug] `GET /api/jobs/:jobId/status` accessible à `viewer` - `backend/routes/jobs.ts:38-51`
**Statut : vérifié le 2026-07-27, pas une faille.** Le rôle `viewer` a un
accès en lecture large par design (dashboard et logs, aucune action
d'écriture) - le statut d'un job de déploiement fait partie de ce qu'un
viewer voit naturellement sur le dashboard (une card en cours de
déploiement). Le middleware global `requireAuth()` sans rôle spécifique
(`backend/index.ts:95-98`, dans `createApp()` - voir « Ordre de montage des routes » plus bas) couvre déjà
cette route avec un accès minimum
`viewer` ; le déclenchement (`POST /api/stacks/:id/redeploy`, réservé à
`operator`+ via `requireAuth(['operator'])` dans `jobs.ts:17`) reste distinct
et correctement restreint. C'est le pattern RBAC standard lecture large /
écriture restreinte, pas une incohérence. Aucune action de code requise.

## Limite de débit derrière un proxy (`trust proxy`, V1 T7)

Réglage : `app.set('trust proxy', ['loopback', 'linklocal', 'uniquelocal'])` (`TRUST_PROXY`,
`backend/middleware/rateLimit.ts`, posé en tête de `createApp()`). `X-Forwarded-For` n'est lu que si le pair TCP
est une adresse de bouclage, link-local ou privée, puis de droite à gauche tant que l'entrée est privée : la
première adresse publique rencontrée est `req.ip`. Jamais `true` (express-rate-limit le refuse,
`ERR_ERL_PERMISSIVE_TRUST_PROXY`), pas de variable `TRUST_PROXY` (après la V1).

Usages de `req.ip`, `req.ips`, `req.secure`, `req.protocol`, `req.hostname` (inventaire du 2026-12-07) :

| Où | Usage | Exploitable ? |
|---|---|---|
| Code de ShipKeeper (`backend/`) | aucun (`grep` vide hors tests) | sans objet |
| Cookie `Secure`, HSTS, CSP | `EXTERNAL_TLS_ENABLED`, jamais `req.secure` ni `req.protocol` | non : un `X-Forwarded-Proto` forgé ne change rien |
| Authentification par proxy | `req.socket.remoteAddress` seulement (`isSourceIpTrusted`) | non : test `trustProxy.integration.test.ts`, socket hors allowlist et `X-Forwarded-For` dans l'allowlist → 401 |
| express-rate-limit 7.5.1 | `keyGenerator` par défaut : `request.ip` (clé des deux limiteurs) | voir limite ci-dessous |
| serve-static, send, finalhandler, cors, helmet, cookie-parser, body-parser | aucun | sans objet |
| express 4.22.3 | définit les getters, ne les lit pas pour ses propres décisions | sans objet |

Garanties testées (`backend/__tests__/trustProxy.integration.test.ts`, vrai `createApp()` et vrais limiteurs) : accès
direct depuis une IP publique limité à la 11e tentative ; `X-Forwarded-For` envoyé par un pair public ignoré, même
changé à chaque requête ; deux clients derrière un proxy privé (réseau Docker 172.18.0.0/16, ou `::ffff:10.0.0.3`)
ont deux compteurs ; une chaîne forgée devant le proxy ne compte que par l'entrée ajoutée par le proxy.

**Limite assumée** : un pair du réseau local (adresse privée) peut forger `X-Forwarded-For` et changer de compteur à
volonté, donc contourner la limite par IP. Le ralentissement par compte (`failed_login_attempts`, attente
exponentielle bornée à 60 s, `backend/routes/auth.ts`) ne dépend pas de l'IP et reste actif. De même, si Docker
fait passer les connexions publiques par son proxy en espace utilisateur (adresse du pont, 172.17.0.1), leur
`X-Forwarded-For` serait lu : publier ShipKeeper sur Internet suppose un reverse proxy devant lui.

## Dépendances de production (`npm audit --omit=dev`, V1 T10)

Relevé du 2026-12-07, avant et après mise à jour sans version majeure :

| Paquet | Avis | Avant | Après |
|---|---|---|---|
| body-parser (via express 4.22.3, `~1.20.5`) | GHSA-27r3-jxmh-p828, déni de service par octets après un corps compressé | 1.20.8, élevée | 1.20.9, corrigé |
| react-router, react-router-dom | GHSA-2rq8-3rm6-2w8f (rendu SSR), GHSA-qhgm-jj2j-75wj (turbo-stream) | 7.18.4, élevée | 7.18.6, corrigé |
| zod | GHSA-mrhx-c7xc-m3w5 | 3.25.76, élevée | inchangé, analyse ci-dessous |

Total : 4 élevées avant, 1 élevée après (zod), aucune critique.

Relevé du 2026-12-19 (1.0.2), alertes Dependabot du dépôt public de portée `runtime` :

| Paquet | Avis | Avant | Après |
|---|---|---|---|
| semver (direct, et via jsonwebtoken 9.0.3) | GHSA-rfgr-cjwv-66j6 (CVE-2026-137201), CPU quadratique à l'analyse d'une plage | 7.8.5, moyenne | 7.8.6, corrigé |
| zod | GHSA-mrhx-c7xc-m3w5 (CVE-2023-54404) | 3.25.76, élevée | inchangé, analyse ci-dessous |

semver n'était pas exploitable non plus : l'avis vise les API de plage (`new Range()`, `validRange()`, `satisfies()`,
`maxSatisfying()`, `minSatisfying()`) sur une chaîne non fiable. Le code n'appelle que `coerce`, `valid`, `gt` et
`gte` (`backend/services/imageVersion.ts:105`, `:135`, `backend/services/portainer.ts:226`,
`backend/services/deployOutcome.ts:169-171`, `backend/services/portainerCompatibility.ts:32-55`). jsonwebtoken 9.0.3
appelle bien `satisfies()`, mais seulement sur `process.version`, avec une plage constante écrite dans son code et
évaluée une fois au chargement (`node_modules/jsonwebtoken/lib/asymmetricKeyDetailsSupported.js:3`, `>=15.7.0` ;
`psSupported.js:3`, `^6.12.0 || >=8.0.0` ; `rsaPssKeyDetailsSupported.js:3`, `>=16.9.0`) : aucune chaîne venue
d'une requête n'y passe. Mise à jour faite parce qu'elle ne coûte qu'un patch.

### zod : GHSA-mrhx-c7xc-m3w5, non exploitable dans ShipKeeper

**Avis** (GHSA-mrhx-c7xc-m3w5, CVE-2023-54404, publié le 2026-10-01, CVSS 7.5,
`AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:H`, CWE-770, origine : colinhacks/zod#1872) : en validant un tableau, zod
accumule une erreur par élément invalide, sans plafond ni arrêt anticipé. Un tableau assez grand épuise la mémoire
du processus. Plage vulnérable `< 4.6.6`, zod 3 compris. Le correctif n'existe qu'en zod 4 (4.6.6, `npm audit`
propose 4.6.7), une version majeure : migration après la V1.

**Vérifié dans la version installée** (zod 3.25.76, `node_modules/zod/v3/types.js`, `ZodArray._parse`, ligne 1747 et
suivantes) : une borne `.max()` ou `.length()` dépassée ajoute une erreur et marque le résultat invalide, mais
n'arrête pas le parcours. Chaque élément est ensuite validé (`[...ctx.data].map(...)`), et ses erreurs rejoignent
`ctx.common.issues`. Une borne de longueur ne protège donc pas : seule la taille des données reçues compte.

**Code concerné** : les seuls schémas contenant un tableau ou un enregistrement (inventaire `grep` de `z.array`,
`z.record`, `z.tuple`, `z.set` hors tests, refait le 2026-12-19) sont :

| Schéma | Données validées | Source |
|---|---|---|
| `stackStateSchema.Env` (`backend/services/portainer.ts:462`, validé ligne 491) | variables de la stack, relues avant le PUT | réponse de Portainer |
| `deploymentStatusSchema.DeploymentStatus` (`backend/services/portainer.ts:528`, validé ligne 638) | statut d'un déploiement asynchrone | réponse de Portainer |
| `ComposeFileSchema.services` (`backend/services/composeResolver.ts:27`, validé ligne 94) | services du compose | fichier de stack lu dans Portainer |

Inventaire complété le 2026-12-26 avec les schémas qui acceptent une valeur sans en définir la forme (`grep` de
`z.any(`, `z.unknown(` et `.passthrough(` hors tests). Aucun ne parcourt la valeur reçue, ils sont donc hors du
périmètre de l'avis : `ZodUnknown._parse` renvoie la donnée telle quelle (`node_modules/zod/v3/types.js:1693-1702`),
et le mode `passthrough` recopie les clés inconnues sans les valider (`types.js:1967-1973`). Aucun `z.any()`.

| Schéma | Données acceptées sans forme | Source |
|---|---|---|
| `ComposeServiceSchema.build` (`backend/services/composeResolver.ts:22`), `z.unknown()` | clé `build:` d'un service, seule sa présence compte | fichier de stack lu dans Portainer |
| `ComposeServiceSchema` et `ComposeFileSchema` (`composeResolver.ts:24` et `:28`), `.passthrough()` | autres clés du compose (`volumes`, `networks`, `extends`…), jamais lues | fichier de stack lu dans Portainer |
| `stackStateSchema.GitConfig` et `.AutoUpdate` (`backend/services/portainer.ts:464-465`), `z.unknown()` | configuration Git et mise à jour automatique de la stack | réponse de Portainer |

**Chemin d'exploitation, schéma par schéma** :
- `Env` : il faudrait une stack aux dizaines de milliers de variables de forme invalide (`value` non chaîne). Portainer
  ne stocke que des chaînes, et créer ces variables demande le droit de modifier la stack dans Portainer.
- `DeploymentStatus` : tableau écrit par Portainer lui-même, quelques entrées par déploiement.
- `services` : `z.record`, hors du périmètre de l'avis (`ZodArray`). Celui qui écrit le compose peut déjà lancer
  n'importe quel conteneur sur l'hôte, ce qui est bien plus grave qu'arrêter ShipKeeper.

**Exposition réelle** :
- Aucune entrée HTTP ne contient de tableau : les schémas des routes (`backend/routes/*`, `backend/schemas/*`) et
  de l'environnement (`backend/config/env.ts`) n'ont que des objets, chaînes, nombres et énumérations. Un tableau
  envoyé dans une clé inconnue est retiré par `z.object` sans être parcouru.
- Sans compte, seules `POST /api/auth/setup`, `/login`, `/refresh` et `/logout` sont joignables ; leur corps est en
  outre limité à 100 Ko par `express.json()` (limite par défaut, `backend/index.ts:94`).
- Les trois schémas concernés lisent des réponses de Portainer, appelé avec la clé API. Fournir un tableau
  démesuré exige de contrôler Portainer, donc déjà les hôtes : hors du modèle de menace.

Conclusion : pas exploitable sans compte, ni avec un compte. À reprendre lors du passage à zod 4 (après la V1).

## Démarrage et fichiers sur disque

Quatre comportements vérifiés par l'audit du 2026-08-23/24, jamais documentés nulle part
avant cette section (angle mort documentaire, pas un DOC-DRIFT - le code faisait déjà ce
qu'on attendrait, seul le texte manquait) :

- **Permissions `chmod 600` sur la base SQLite** (`backend/db/filePermissions.ts`,
  `restrictDbFilePermissions()`) : appliquées au fichier principal **et** aux sidecars
  `-wal`/`-shm` à **chaque démarrage** (`backend/index.ts:133`), pas seulement à la
  création initiale. **Réappliquées sur chaque fichier de backup** généré par la
  rotation (`backend/db/backup.ts:56`, appelé après `backupDatabaseFile()`) - pas
  seulement sur le fichier live. Un échec de `chmod` est un WARN Pino non-fatal
  (`filePermissions.ts:10-11`), jamais un `throw` : ShipKeeper démarre quand même plutôt
  que de bloquer sur un filesystem qui ne supporte pas les permissions Unix (ex. certains
  montages réseau).
- **Backup avant migration** : `backupDatabaseBeforeMigration()`
  (`backend/db/backup.ts:37`), contrôlée par `DB_BACKUP_BEFORE_MIGRATE`
  (`backend/config/env.ts:81`), gatée par `hasPendingMigrations()`
  (`backend/db/client.ts:147`). Appelée dans `backend/index.ts:125`, avant
  `runMigrations()` - pour permettre un rollback manuel si une migration corrompt les
  données.
- **Résumés LLM désactivés jusqu'à la V2** (`shared/features.ts`) :
  `getLLMClient()` renvoie `null` quelles que soient les variables `LLM_*` - aucun appel
  sortant vers un LLM (ni sondage, ni test de connectivité), donc aucune donnée (noms
  d'images) envoyée à un fournisseur tiers. Au démarrage, un WARN de présence (**aucun appel
  réseau**) signale seulement que `LLM_PLATFORM` est renseignée mais ignorée.
  À la réactivation : le check de connectivité redevient **lazy**, déclenché uniquement par
  `GET /api/health/status` (`llmClient.checkConnectivity()`) ; un `LLM_PLATFORM` configuré
  mais injoignable ne produit jamais de WARN au démarrage. Le check Anthropic passe par
  `GET /v1/models` (non facturé) - ne jamais revenir à un `POST /messages`, facturé à chaque
  affichage de Paramètres.
- **`-wal`/`-shm` et permissions** (`backend/index.ts:127-133`) : le second appel à
  `restrictDbFilePermissions()` après `runMigrations()` est de la défense en profondeur,
  pas un correctif du chemin nominal - SQLite crée déjà `-wal`/`-shm` en héritant le mode
  0600 du fichier principal (comportement de la VFS Unix de SQLite, vérifié
  empiriquement, non garanti formellement par la documentation SQLite). Ce second appel
  sécurise ces fichiers si ce comportement d'héritage change un jour, ou si le premier
  appel avait échoué silencieusement (WARN non-fatal, voir ci-dessus).

## Messages d'erreur
- UI : messages génériques - ne jamais révéler quelle variable est incorrecte
- Logs serveur : détails techniques en anglais uniquement
- Portainer 401 ou 403 : `logger.error()` (niveau Pino `error`, pas `fatal` : le processus
  continue en mode dégradé) avec le message `Portainer authentication failed (401) - check
  your credentials` (ou `(403)` : clé reconnue sans les droits nécessaires), suffixé d'une
  référence d'erreur `errorRef('E002')`, émis une seule fois par changement d'état
  (`backend/services/portainerStatus.ts`). Détection par `GET /api/users/me` :
  `/api/system/status` est public et ne valide pas la clé. UI : message
  générique, sans nommer la variable.

## Endpoints
- `GET /health` : public, retourne uniquement `{ "status": "ok" }`
- `GET /api/health/status` : authentifié (operator+)
- Toutes les routes `/api/*` (hors `/api/auth/*`, `/api/config/public`) : auth middleware
  obligatoire (voir « Ordre de montage des routes » ci-dessous). Validation Zod sur
  `req.body` (middleware `validate()`) et sur les paramètres d'URL sensibles
  (middleware `validateParams()`, `backend/middleware/validate.ts`) - appliquée route par
  route, pas un filet global automatique.

## Ordre de montage des routes (`backend/index.ts`, fonction `createApp()`) - mécanisme de sécurité, pas un détail

Il n'existe aucune whitelist explicite de routes publiques dans le code. Ce qui est
public ou protégé dépend entièrement de l'**ordre de montage** dans `createApp()`
(`backend/index.ts`) :

```
88   app.use(healthRouter)                  // avant le middleware global - public
89   app.use(publicConfigRouter)             // avant le middleware global - public
90   app.use('/api/auth', authRouter)        // avant le middleware global - public

92   // All /api/* routes except /api/auth/* require authentication. Segment-exact match...
95   app.use('/api', (req, res, next) => {
96     if (req.path === '/auth' || req.path.startsWith('/auth/')) return next()
97     return requireAuth()(req, res, next)
98   })

100  app.use('/api/admin', adminRouter)      // après - protégé
101  app.use('/api/environments', ...)       // après - protégé
102  app.use('/api', stacksRouter)           // après - protégé
103  app.use('/api', imagesRouter)           // après - protégé
104  app.use('/api', jobsRouter)             // après - protégé
105  app.use('/api/settings', settingsRouter)// après - protégé
106  app.use('/api', logsRouter)             // après - protégé
107  app.use('/api', scanRouter)             // après - protégé
```

Express exécute les middlewares dans l'ordre de montage : `healthRouter`,
`publicConfigRouter` et `authRouter` répondent déjà avant même d'atteindre le middleware
global d'auth (ligne 95), donc leur exclusion vient de leur **position**, pas d'une
liste de routes publiques déclarée quelque part. Tout routeur métier ajouté doit être
monté **après** la ligne 98 pour être protégé - un nouveau `app.use('/api/...', ...)`
ajouté par erreur avant cette ligne serait silencieusement public.

Le match d'exclusion `/auth` est **segment-exact** (`req.path === '/auth' ||
req.path.startsWith('/auth/')`), pas un simple préfixe - durcissement préventif ajouté
lors de cet audit : un `req.path.startsWith('/auth')` aurait aussi exclu une route
hypothétique future comme `/api/authorize-x` de la protection, sans qu'aucune route
actuelle ne soit concernée aujourd'hui.

`GET /api/jobs/:jobId/status` (`backend/routes/jobs.ts`) est protégé par ce middleware
global sans rôle spécifique requis (accès minimum `viewer`) - voir finding #5 ci-dessus,
comportement voulu, pas une faille.

Couverture de test : `backend/__tests__/index.integration.test.ts` instancie l'app réelle
assemblée (pas un routeur isolé) et vérifie que la frontière public/protégé tient -
`GET /health`, `GET /api/config/public` et `POST /api/auth/login` répondent sans token ;
un routeur métier (`GET /api/environments`) répond 401 sans token. Une régression future
qui casserait l'ordre de montage fait échouer ce test.

## API Web navigateur et contexte sécurisé (secure context)

Toute API Web navigateur soumise à restriction de contexte sécurisé (HTTPS ou
localhost uniquement - notamment `crypto.randomUUID`, `navigator.clipboard`, et par
extension `navigator.share`, `navigator.geolocation`, `crypto.subtle`, service workers)
doit être vérifiée AVANT intégration dans le frontend.

Le déploiement HTTP direct (`EXTERNAL_TLS_ENABLED=false`) est un mode de déploiement de
premier ordre documenté pour ce projet - pas un edge case. Toute API indisponible dans ce
mode doit avoir :
- un fallback fonctionnel quand un existe (ex: `crypto.getRandomValues` pour
  `crypto.randomUUID`, `document.execCommand('copy')` pour `navigator.clipboard` - voir
  `frontend/src/lib/uuid.ts` et `frontend/src/lib/clipboard.ts`)
- à défaut de fallback possible, un traitement d'erreur explicite et visible (jamais un
  throw non catché, jamais un échec silencieux)

Avant d'utiliser une nouvelle API `navigator.*` ou `crypto.*` : vérifier sa disponibilité
hors contexte sécurisé (MDN, section « Secure context required ») avant de l'intégrer
sans garde.

La règle ESLint `no-restricted-syntax` (`.eslintrc.cjs`, scope `frontend/src`) applique ce garde-fou mécaniquement pour les formes directes et `window.`/`globalThis.` ; seuls les wrappers `lib/uuid.ts` et `lib/clipboard.ts` sont exemptés. La déstructuration (`const { randomUUID } = crypto`) n'est pas détectée.

## Ce qui n'est JAMAIS exposé en UI
- URLs des services (Portainer, LLM, ntfy)
- Valeurs des variables d'environnement
- Quelle variable d'environnement est incorrecte
- Stack traces Node.js

## Test de non-régression obligatoire
```typescript
it('should never expose API key', () => {
  const exports = Object.values(portainerModule)
  exports.forEach(val => {
    expect(JSON.stringify(val)).not.toContain(process.env.PORTAINER_API_KEY)
  })
})
```
