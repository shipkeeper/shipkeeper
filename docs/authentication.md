# Authentification & Autorisation

Ce document décrit le modèle de sécurité tel qu'implémenté dans le code :
`backend/middleware/auth.ts`, `backend/routes/auth.ts`,
`backend/services/auth.ts`, `backend/routes/admin.ts`, et les migrations
`backend/db/migrations/0001_initial_schema.sql` /
`0005_log_actor_attribution.sql`.

## Flux d'authentification implémenté

ShipKeeper propose deux modes, mutuellement exclusifs au niveau d'une même
requête, contrôlés par `AUTH_PROXY_ENABLED` :

### Mode 1 - Auth locale (JWT + refresh token), mode par défaut

**Hash des mots de passe** (`backend/services/auth.ts`) :
- Algorithme **scrypt** (`node:crypto`), paramètres `N=16384, r=8, p=5`,
  longueur de clé dérivée 64 octets.
- Sel aléatoire de 16 octets (`randomBytes`), encodé en hex.
- Format de stockage : `scrypt$N$r$p$<sel_hex>$<hash_hex>` (colonne `users.password_hash`) : les
  paramètres sont stockés avec le haché et relus à la vérification, bornés (N puissance de 2 entre 2^10
  et 2^17, r de 1 à 16, p de 1 à 16, mémoire 128·N·r de 64 Mio au plus). Un haché illisible refuse la
  connexion, sans exception.
- Ancien format `"<sel_hex>:<hash_hex>"` (N=16384, r=8, p=1) toujours accepté ; la première connexion
  réussie le réécrit au format courant, sans toucher `credentials_changed_at` ni les sessions (le mot de
  passe ne change pas). Tant qu'il n'est pas réécrit, un ancien compte se vérifie plus vite qu'un compte
  au format courant : écart transitoire, qui disparaît à sa première connexion.
- Comparaison via `timingSafeEqual` pour éviter les attaques temporelles.
- La route `POST /api/auth/login` exécute systématiquement `verifyPassword`
  (avec un hash factice si l'utilisateur n'existe pas) avant de répondre, pour
  ne pas révéler par le temps de réponse si le username existe.

**Structure des tokens** :
- `access_token` : JWT signé (`jsonwebtoken`) avec `AUTH_SECRET`, payload
  `{ sub: userId, username, role }`, `expiresIn` = `AUTH_ACCESS_TOKEN_TTL`.
  Transmis en cookie `access_token`, `httpOnly`, `secure` si
  `NODE_ENV === 'production'`, `sameSite` = `strict` en production sinon
  `lax`.
- `refresh_token` : valeur aléatoire opaque de 64 octets (`randomBytes`,
  hex), **non-JWT**. Stocké en base **hashé en SHA-256** (`user_sessions.refresh_token`),
  jamais en clair côté serveur. Transmis en cookie `refresh_token`,
  `httpOnly`, mêmes flags `secure`/`sameSite` que l'access token, `path`
  restreint à `/api/auth`.

**TTL réels** (lus depuis les defaults Zod de `backend/config/env.ts`, valeur
effective = variable d'env si définie) :
- `AUTH_ACCESS_TOKEN_TTL` : défaut **900 s (15 min)**.
- `AUTH_REFRESH_TOKEN_TTL` : défaut **28800 s (8 h)**.

**Cycle de vie d'une session** (table `user_sessions`) :
- `POST /api/auth/login` : crée une ligne (`id`, `user_id`, `refresh_token`
  hashé, `created_at`, `expires_at`, `revoked_at = null`).
- `POST /api/auth/refresh` : lit le cookie `refresh_token`, le hash, cherche
  la session correspondante ; si absente, révoquée (`revoked_at` non nul) ou
  expirée (`expires_at` dépassé), répond `401`. Sinon, émet un nouvel
  `access_token` (le refresh token lui-même n'est pas renouvelé).
- `POST /api/auth/logout` : marque la session correspondant au cookie
  `refresh_token` comme `revoked_at = now()`, puis vide les deux cookies.
- Une tâche de purge (`purgeExpiredSessions`, `backend/services/scheduler.ts`)
  supprime les sessions expirées (`expires_at` dépassé) ou révoquées
  (`revoked_at` non nul) : une fois au démarrage du scheduler, puis tous les
  jours à minuit (`0 0 * * *`, cron fixe indépendant de `CRON_SCHEDULE`).

**Premier démarrage** : `GET /api/auth/setup` indique si aucun utilisateur
n'existe (`setupRequired`) ; `POST /api/auth/setup` ne fonctionne que si la
table `users` est vide (sinon `409`), crée le premier utilisateur avec le
rôle `admin`.

**Changement de mot de passe** - deux flux distincts, jamais interchangeables :

- **Self-service** (`POST /api/auth/password`, `backend/routes/auth.ts`) : tout rôle
  authentifié peut changer son propre mot de passe. Body `{ currentPassword, newPassword }`
  (Zod : `currentPassword` non vide, `newPassword` min. 8 caractères - même règle que le setup
  wizard et la création d'utilisateur, aucune règle de complexité au-delà de la longueur).
  `currentPassword` vérifié via `verifyPassword` (même mécanisme scrypt qu'au login) ; échec →
  `401` générique (`{ error: 'Unauthorized' }`), aucun indice ne distingue ce cas d'un autre
  échec d'auth. Succès : hash mis à jour, **toutes** les sessions actives révoquées (y compris
  la session courante - aucune exception, décision produit assumée), cookies `access_token`/
  `refresh_token` clearés dans la même réponse. Resoumettre le mot de passe actuel est
  intentionnellement autorisé (mécanisme légitime de déconnexion forcée globale). Protégé par
  `authLimiter` (10 req/15 min, `backend/index.ts`).
- **Reset admin→tiers** (`PUT /api/admin/users/:id` avec `password`, `backend/routes/admin.ts`,
  déjà documenté ci-dessous) : un admin fixe le mot de passe d'un **autre** utilisateur, sans
  vérification de l'ancien mot de passe. **Explicitement bloqué sur soi-même** (`400`, message
  renvoyant vers `POST /api/auth/password`) - un admin ne peut pas s'auto-reset via ce endpoint,
  il doit passer par le flux self-service comme n'importe quel rôle.

Les deux flux partagent `revokeAllSessionsAndMarkCredentialsChanged()`
(`backend/services/auth.ts`) pour la révocation de session + `credentials_changed_at`, appelée
dans la même transaction que l'écriture du mot de passe (finding #2, audit 2026-07-27).

### Mode 2 - Auth déléguée à un proxy (`AUTH_PROXY_ENABLED=true`)

Dans `requireAuth()` (`backend/middleware/auth.ts`), si
`env.AUTH_PROXY_ENABLED` est vrai, **avant toute lecture du header
username** :
1. **Vérification du secret partagé** (`X-Proxy-Auth-Secret`, comparé à
   `AUTH_PROXY_SECRET` via `timingSafeEqual`) : garantie de base,
   obligatoire, indépendante de la topologie réseau. Header absent, tableau
   (header dupliqué), ou valeur ne correspondant pas → `401 Unauthorized`.
2. **Vérification optionnelle de l'IP source** (`AUTH_PROXY_TRUSTED_IPS`,
   liste de CIDR) : si configurée, `req.socket.remoteAddress` (jamais
   `req.ip`/`trust proxy`, qui peut être nourri par un `X-Forwarded-For`
   forgé) doit appartenir à l'allowlist. Cette couche est **en ET logique**
   avec le secret - jamais un OU qui permettrait de contourner l'un par
   l'autre. Non configurée (liste vide) → cette couche ne bloque rien.

   > **Limite connue** : `AUTH_PROXY_TRUSTED_IPS` doit contenir l'IP du
   > **dernier saut TCP réel** avant ShipKeeper. Si un composant intermédiaire
   > existe entre le proxy d'authentification et ShipKeeper (reverse-proxy
   > interne, load balancer), c'est l'IP de ce composant qu'il faut
   > whitelister, pas celle du proxy d'auth - et si cet intermédiaire ne
   > vérifie rien lui-même, la couche allowlist n'apporte aucune garantie
   > réelle à cet endroit précis. Aucune détection automatique de topologie
   > multi-sauts : à la charge de l'administrateur d'identifier le bon saut
   > pour son déploiement.

   Toute entrée malformée dans `AUTH_PROXY_TRUSTED_IPS` (CIDR invalide) fait
   échouer le démarrage de ShipKeeper (`FATAL`, voir `backend/config/env.ts`) -
   jamais ignorée silencieusement. Chaque entrée doit être en notation
   CIDR même pour une IP unique (`/32` en IPv4, `/128` en IPv6).
3. Lecture du header HTTP nommé par `AUTH_PROXY_HEADER` (défaut
   `Remote-User`), en minuscules (`req.headers[...]`).
4. Si absent ou non-string : `401 Unauthorized`.
5. Recherche d'un utilisateur existant en base par `username` égal à la
   valeur du header. **Aucune création automatique** : si l'utilisateur
   n'existe pas en base, `401 Unauthorized`.
6. Vérification du rôle requis pour la route (`403 Forbidden` si
   insuffisant), puis `req.user` est peuplé et la requête continue.

Toute vérification échouée (étapes 1, 2, 4, 5) répond avec le **même corps
générique** `{ error: 'Unauthorized' }` - un client ne peut jamais déduire
de la réponse laquelle des vérifications a échoué ; la cause réelle n'est
loggée que côté serveur (Pino, jamais le secret en clair - redaction
configurée dans `backend/logger.ts`).

Ce mode ignore entièrement les cookies JWT - il n'y a pas de mode hybride
par requête individuelle : le choix se fait globalement via
`AUTH_PROXY_ENABLED`.

## Rôles et permissions réellement vérifiées

Trois rôles, stockés dans `users.role` (contrainte SQL
`CHECK(role IN ('admin','operator','viewer'))`) :

```ts
const ROLE_RANK: Record<Role, number> = { viewer: 0, operator: 1, admin: 2 }
```

`requireAuth(roles)` autorise l'accès si le rang du rôle de l'utilisateur est
**supérieur ou égal** au rang du rôle le plus permissif requis (`hasRole`).
Un rôle plus élevé hérite donc des permissions des rôles inférieurs.
`requireAuth()` sans argument n'exige qu'une authentification valide, quel
que soit le rôle.

Vérifications de rôle trouvées par grep sur toutes les routes
(`backend/routes/*.ts`, `backend/index.ts`) :

| Route | Rôle minimum requis |
|---|---|
| `app.use('/api', ...)` (garde globale, toutes routes `/api/*` sauf `/api/auth/*`) | Authentifié (rôle quelconque) |
| `GET /api/auth/me` | Authentifié (rôle quelconque) |
| `GET/POST /api/auth/setup`, `POST /api/auth/login`, `POST /api/auth/refresh`, `POST /api/auth/logout` | Public (aucune auth) |
| `GET /api/health/status` | `operator` |
| `POST /api/images/recheck` | `operator` |
| `POST /api/stacks/:id/redeploy` | `operator` |
| `GET /api/jobs/:jobId/status` | Pas de `requireAuth` explicite dans `backend/routes/jobs.ts` - couverte uniquement par la garde globale `/api` (authentifié, rôle quelconque) |
| `GET /api/logs`, `GET /api/logs/actors` | `viewer` |
| `DELETE /api/logs` | `admin` |
| `POST /api/scan` | `operator` |
| `GET /api/settings` | `viewer` |
| `PUT /api/settings/notifications` | `operator` |
| `PUT /api/settings/scheduler` | `operator` |
| `PUT /api/settings/stale-recheck` | `operator` |
| `PUT /api/settings/logs` | `admin` |
| `GET /api/config/public` | Public (aucune auth) - hors du montage global `/api`, expose uniquement `defaultLanguage` (cf. `DEFAULT_LANGUAGE`), aucune donnée sensible |
| Toutes les routes `/api/admin/*` (gestion utilisateurs, sessions) | `admin` (`adminRouter.use(requireAuth(['admin']))`) |
| `GET /api/stacks`, `GET /api/environments` | Pas de `requireAuth` explicite dans le fichier de route - couvertes uniquement par la garde globale `/api` (authentifié, rôle quelconque) |

### Paramètres - granularité UI par bloc

Le frontend (`frontend/src/pages/Settings.tsx`) reflète la matrice ci-dessus au niveau
de chaque bloc de la page Paramètres : un bloc reste **visible** pour un rôle
insuffisant, mais ses contrôles passent en lecture seule (`disabled`), sauf le bloc
Administration qui reste entièrement masqué pour un non-admin.

| Bloc | Rôle minimum pour éditer |
|---|---|
| Connexions, Résumés IA (bloc masqué jusqu'à la V2) | `viewer` (lecture seule de toute façon - aucune mutation possible) |
| Notifications, Planification, Contrôle d'ancrage | `operator` |
| Logs | `admin` |
| Langue | `viewer` - préférence par navigateur (`localStorage`), aucune route backend de mutation |
| Administration | `admin` (bloc masqué, pas seulement lecture seule, pour les autres rôles) |

**Règles supplémentaires appliquées dans `backend/routes/admin.ts` :**
- Un admin ne peut pas se rétrograder lui-même (`PUT /api/admin/users/:id`
  refuse un changement de `role` sur son propre compte).
- Un admin ne peut pas supprimer son propre compte
  (`DELETE /api/admin/users/:id`).
- Suppression du dernier admin refusée (`400`) si le compte ciblé a le rôle
  `admin` et que le décompte total d'admins est `<= 1`.

> Le rôle `operator` est pleinement supporté côté backend (contrainte SQL,
> validation Zod, guards de routes) et côté UI : `Admin.tsx` permet de
> créer/éditer un utilisateur avec ce rôle (`<select>` sur les 3 rôles),
> pas seulement via un appel direct à l'API.
>
> La route `/admin` elle-même est protégée par rôle côté frontend
> (`App.tsx` : `<ProtectedRoute minRole="admin">`), pas seulement côté
> backend - un `operator`/`viewer` authentifié qui tape l'URL est redirigé
> vers `/` avant que la page ne soit rendue.

## Configuration proxy auth (Authelia / Authentik / Traefik ForwardAuth)

Variables lues (`backend/config/env.ts`) :

| Variable | Défaut | Rôle |
|---|---|---|
| `AUTH_PROXY_ENABLED` | `false` | Active le mode proxy. Chaîne `'true'` transformée en booléen ; toute autre valeur vaut `false`. |
| `AUTH_PROXY_HEADER` | `Remote-User` | Nom du header HTTP porteur du username, lu en minuscules par Express. |
| `AUTH_PROXY_SECRET` | - | **Obligatoire dès `AUTH_PROXY_ENABLED=true`** (absent ou placeholder `CHANGE_ME_...` → échec du démarrage). Comparé à `X-Proxy-Auth-Secret` via `timingSafeEqual`. Minimum 32 caractères - recommandation `.env.example` : `openssl rand -hex 32` (64 caractères), le plancher Zod à 32 reste un choix de sécurité assumé (128 bits, hors de portée d'un brute-force contre une comparaison serveur) et non une incohérence avec la recommandation. |
| `AUTH_PROXY_TRUSTED_IPS` | - (optionnel) | Liste de CIDR séparés par des virgules, allowlist additionnelle sur `req.socket.remoteAddress`. Parsée une seule fois au démarrage (`backend/config/env.ts`) ; le middleware consomme le résultat déjà parsé, il ne re-parse jamais la chaîne brute. |

**Comportement si le header username est absent** (header non présent, vide,
ou de type non-string) : `401 Unauthorized`, avant même toute recherche en
base - mais seulement **après** que le secret partagé (et l'allowlist IP si
configurée) ait été vérifié avec succès, cf. Mode 2 ci-dessus. Il n'y a pas
de repli automatique vers le mode JWT local si `AUTH_PROXY_ENABLED=true` -
le mode est global au processus, pas déterminé requête par requête.

**Limite de débit derrière un proxy** : Express fait confiance à `X-Forwarded-For` quand le pair TCP est une
adresse de bouclage, link-local ou privée (`trust proxy` = `loopback, linklocal, uniquelocal`). Derrière un reverse
proxy du réseau local ou Docker, chaque client a donc son propre compteur ; un pair public ne peut pas injecter
d'adresse. Un pair du réseau local peut en revanche forger l'en-tête et changer de compteur : le ralentissement par
compte reste actif dans tous les cas. L'authentification par proxy ne s'appuie jamais sur cette adresse, seulement
sur celle du socket (`AUTH_PROXY_TRUSTED_IPS`). Détail : `docs/dev/security-rules.md`.

**Prérequis côté opérateur** (déduit du code, non explicite dans un
commentaire) : l'utilisateur dont le username correspond à la valeur du
header doit déjà exister dans la table `users` de ShipKeeper (créé via
`POST /api/admin/users` par un admin, ou via le wizard de setup) - le proxy
ne crée pas de compte automatiquement.

---

## Divergences et points non confirmés

Voir le rapport de fin de mission pour le détail concernant cette page.
