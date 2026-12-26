# ShipKeeper - Contrats API

## Authentification
Toutes les routes `/api/*` sauf `/api/auth/*` et `/health` requièrent :
```
Cookie: access_token=<JWT>
```

## Endpoints

### Auth
```
POST /api/auth/login
  Body: { username: string, password: string }
  200: { user: { id: string, username: string, role: string } }
       + cookies HttpOnly : access_token, refresh_token
  401: { error: string } - backoff exponentiel par compte au-delà de plusieurs
       échecs (voir docs/dev/security-rules.md)

POST /api/auth/refresh
  Cookie: refresh_token
  200: { accessToken: string }

POST /api/auth/logout
  200: {}
```

### Environments
```
GET /api/environments
  200: [{ id: number, name: string, status: 1|2, stackCount: number }]
```

### Stacks
Réaligné sur le code réel (`backend/routes/stacks.ts`, `shared/types.ts`) le 2026-08-22 -
la version précédente de cette section divergeait du code sur les littéraux de statut, le
nom du champ `services`/`images`, et plusieurs champs manquants.
```
GET /api/stacks?environmentId=X
  200: [{
    id: number | null,       // null si stack non gérée par Portainer
    name: string,
    environmentId: number,
    environmentName: string,
    status: 'up-to-date'|'update-available'|'error'|'untracked'
          |'anchor-check'|'anchor-lost'|'local-unresolved',
    images: [{
      name: string,
      cacheKey: string,       // clé normalisée image_digest_cache, requise par POST /api/images/recheck
      currentTag: string,
      localDigest: string | null,
      remoteDigest: string | null,
      hasUpdate: boolean,
      semverLatest: string | null,
      llmSummary: string | null,
      isUntracked: boolean,
      rateLimitedUntil: string | null,
      cacheStale: boolean,
      hasError: boolean,           // dernier échec du registre sans donnée exploitable, ou définitif :
                                   // refus 'registry' toujours ; 'failed' (réseau/5xx) et
                                   // 'rate-limited' (429) seulement sans digest connu - « Erreur »
                                   // quel que soit le chemin de comparaison. Panne passagère avec
                                   // un digest précédent valide : statut calculé conservé.
      fetchError: 'failed'|'rate-limited'|'registry'|'redirect-refused' | null,  // cause du dernier
                                   // échec ; avec hasError false, 'failed' ou 'rate-limited' (indication
                                   // secondaire). 'redirect-refused' : redirection refusée par sécurité
                                   // (E023), refus définitif comme 'registry'
      lastValidDataAt: string | null, // ISO 8601, dernière réponse valide du registre
                                   // (remote_checked_at) - date la donnée comparée pendant la panne
      untrackedReason: 'absent'|'local'|'unmanaged'|'digest-pinned' | null, // pourquoi aucun registre ne suit
                                   // l'image - « Non surveillée » avec sa mention :
                                   // 'absent' dépôt/tag inexistant ou accès refusé sans
                                   // identifiants valides (« Absente du registre ou image privée ») ;
                                   // 'local' construite localement (« Image construite localement ») ;
                                   // 'unmanaged' stack hors Portainer, jamais comparée ni sondée
                                   // (« Stack hors Portainer »)
      verifiedVia: 'dockerhub' | null, // registre qui a réellement vérifié l'image quand ce n'est pas
                                   // celui de son nom (resolved_registry) : relais Docker Hub
                                   // (docker.n8n.io/…) → « Vérifié via Docker Hub »
      staleRetryExhausted: boolean, // cacheStale au-delà de staleRetryMaxAttempts
      localDigestUnresolved: boolean // D4 : origine résolvable, ni ImageManifestDescriptor
                                      // ni remote_config_digest en cache pour comparer
    }],
    isShipKeeper: boolean,
    isExcluded: boolean,
    isManaged: boolean,
    gitManaged: boolean,     // déployée depuis Git : HISSER désactivé, garde E019. Jamais le contenu de GitConfig/AutoUpdate.
    hoistable: boolean,      // réellement hissable : au moins un service avec hasUpdate ET hoistBlocker null.
                             // Le statut agrégé (badge) n'entre pas en compte.
    hoistBlocker: 'unmanaged'|'excluded'|'git-managed'|'deploying'|'local-build' | null,
                             // blocage structurel (motif affiché par HISSER). 'local-build' (service dont
                             // le pull échouerait, voir backend/services/localBuild.ts) n'est évalué que
                             // pour une stack avec mise à jour et sans autre blocage ; les autres toujours
    checkedAt: string | null
  }]
  502: { error: 'STACKS_READ_FAILED', code: 'E022' }
       // liste des conteneurs ou des stacks illisible dans Portainer (injoignable, clé refusée,
       // erreur HTTP) - jamais 200 [] : une liste vide veut dire « aucune stack »
```

### Redeploy
```
POST /api/stacks/:id/redeploy
  Body: aucun. Schéma strict : tout champ envoyé (stackName, environmentId...) → 400, sans appel
        vers Portainer. Le nom et l'environnement viennent de la stack relue dans Portainer.
  200: { jobId: string, waitSeconds: number }
  409: { error: 'DEPLOY_IN_PROGRESS', jobId: string, waitSeconds: number }
       - waitSeconds : DEPLOY_TIMEOUT_SECONDS. Le frontend attend ce délai après le clic, puis relit le statut :
         terminal → toast du résultat ; queued/running/deploying/verifying → toast neutre « toujours en cours côté
         serveur », la carte gardant le blocage `deploying` de la vue serveur jusqu'à la fin réelle (§3.6)
  409: { error: 'HOIST_BLOCKED', code: 'E001'|'E002'|'E003',
         portainerStatus: 'unreachable'|'auth_failed'|'too_old' }
       - état Portainer en cache non « ok » : aucun job créé, aucun appel vers Portainer
  409: { error: 'STACK_EXCLUDED', code: 'E020' }
       - nom relu dans Portainer présent dans EXCLUDED_STACKS : aucun job créé, aucune écriture
  409: { error: 'LOCAL_BUILD', code: 'E021' }
       - compose relu dans Portainer : un service construit localement (build:, ou image confirmée
         locale) sans pull_policy qui saute le pull - le pull du hissage échouerait. Aucun job créé,
         aucune écriture. Revérifié au démarrage du job (défense en profondeur).
  409: { error: 'NOTHING_TO_HOIST', code: 'E029' }
       - prédicat « hissable » (isHoistable) appliqué par le serveur sur la vue de la stack, celle de
         GET /api/stacks recalculée à la requête (readStackView) : aucune image n'a de mise à jour (hasUpdate),
         ou aucun conteneur relevé. Aucun job créé, aucun PUT. Les blocages qui ont leur propre réponse la
         gardent : un job en vol (409 DEPLOY_IN_PROGRESS), une stack Git (job refusé en E019). Après un
         E024, les anciens conteneurs tournent encore : la mise à jour reste proposée, un nouvel essai part.
  502: { error: 'STACK_READ_FAILED', code: 'E018' }
       - Name ou EndpointId illisible dans Portainer, ou compose illisible, ou vue de la stack illisible
         (liste des conteneurs) : aucun job créé, aucune écriture

GET /api/jobs/:jobId/status
  200: {
    status: 'queued'|'running'|'deploying'|'verifying'|'success'|'error'|'unknown'|'interrupted',
    code: 'E009'|'E018'|'E019'|'E020'|'E021'|'E024'|'E025'|'E027'|'E028'|null,
    updatedAt: string,
    deadlineAt: string
  }
       - status (docs/dev/design-b-deploy-tracking.md §3.2) : deploying = PUT envoyé, Portainer déploie ;
         verifying = Portainer a réussi, conteneurs mis à jour en attente de preuve ; unknown = résultat
         impossible à prouver. Terminaux : success, error, unknown, interrupted.
       - code : E0xx du résultat (docs/errors.md), filtré sur DEPLOY_RESULT_CODES (shared/types.ts), jamais
         error_message : refus avant le PUT (E018 à E021) et résultats du suivi ; null en cours, pour un succès, ou
         pour un code hors de cette liste (E001 à E003 d'un refus au démarrage du job)
       - updatedAt : finished_at, sinon started_at
       - deadlineAt : échéance réelle du job, jamais plus tôt que la fin possible de sa phase.
         verifying : verifying_since + DEPLOY_TIMEOUT_SECONDS ; PUT parti : put_sent_at + 16 min (asynchrone)
         ou 20 min (synchrone, issue inconnue, mode pas encore connu) + DEPLOY_TIMEOUT_SECONDS ; PUT pas encore
         parti : started_at + 20 min + DEPLOY_TIMEOUT_SECONDS. Informatif : le frontend arrête d'attendre à
         waitSeconds après le clic (réponse du POST), jamais à deadlineAt.
  404: { error: 'Job not found' }
```

### Health
```
GET /health
  200: { status: 'ok' }          ← PUBLIC, minimal

GET /api/health/status            ← AUTH requis (operator+)
  200: {
    portainer: 'connected'|'error'|'not_configured',
    ntfy: 'connected'|'error'|'not_configured',
    llm: 'connected'|'error'|'not_configured', // toujours 'not_configured' tant que les résumés LLM sont désactivés (V2)
    airflow: 'connected'|'error'|'not_configured',
    dockerhub: 'connected'|'error'|'not_configured'
  }
```

### Portainer (authentifié - GET tous rôles, servi depuis le cache ; POST recheck operator)
```
GET /api/portainer/status
  200: {
    status: 'ok'|'unreachable'|'auth_failed'|'too_old',
    checkedAt: string | null,
    version: string | null,        // dernière version détectée
    compatible: boolean | null,    // version >= minimumRequired
    maintained: boolean | null,    // ligne non arrivée en fin de support
    minimumRequired: string,       // '2.27.0'
    maintainedLines: [{ line: string, endOfSupport: string }]   // endOfSupport : AAAA-MM
  }
       - aucun appel vers Portainer ; absent de /api/config/public

POST /api/portainer/status/recheck          ← bouton « Réessayer » (operator, masqué pour un viewer)
  200: même forme que GET /api/portainer/status
       - revérifie Portainer, sauf si le dernier résultat a moins de
         PORTAINER_RECHECK_MIN_INTERVAL_MS (15 s) : il est alors renvoyé tel quel
  403: viewer - aucune revérification, aucun appel vers Portainer
```

### À propos (authentifié, tous rôles)
```
GET /api/about
  200: { version: string }   // '1.0.2' (image publiée), 'dev' ou un SHA court (build locale)
       - SHIPKEEPER_VERSION, injectée au build depuis le tag (Dockerfile, release.yml) ;
         une valeur d'une autre forme est remplacée par 'dev'
       - jamais exposée sans session : absente de /health, de /api/config/public et du
         bundle frontend (public)
  401: sans session
```

### Logs
```
GET /api/logs?type=scan|deploy&limit=50&actor=username
  200: [{ id, type: 'scan'|'deploy', environment, status, started_at, finished_at, actor, details }]
  // Sondage : status 'error' seulement si l'environnement n'a pas pu être sondé (envs_offline > 0 :
  // hors ligne, liste des stacks refusée) ; sinon 'success', images en échec comptées dans
  // details.errors. Hissage : status de deploy_history.

DELETE /api/logs
  200: { deleted: number }
```

### Settings
```
GET /api/settings
  200: { cron, deployTimeout, logRetention, language, notifications: {...} }

PUT /api/settings
  Body: Partial<Settings>
  200: Settings
```

### Admin
```
GET /api/admin/users              ← Admin uniquement
POST /api/admin/users
PUT /api/admin/users/:id
DELETE /api/admin/users/:id

GET /api/admin/sessions           ← Admin uniquement
DELETE /api/admin/sessions/:id
```

## Codes d'erreur standard
```
400 Bad Request     - Validation Zod échouée
401 Unauthorized    - Token manquant ou expiré
403 Forbidden       - Rôle insuffisant
404 Not Found       - Ressource inexistante
409 Conflict        - Job déjà en cours
429 Too Many Requests - Rate limit
500 Internal Error  - Erreur serveur (détails dans logs uniquement)
```
