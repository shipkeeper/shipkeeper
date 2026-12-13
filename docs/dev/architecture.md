# ShipKeeper - Architecture

## Vue d'ensemble
Single container Docker : frontend React buildé servi par Express.

## Backend (Node.js + Express + TypeScript)
```
backend/
├── index.ts              # Point d'entrée
├── config/env.ts         # Validation Zod - PORTAINER_API_KEY non exporté
├── db/
│   ├── client.ts         # Connexion SQLite
│   ├── migrations/       # Fichiers .sql numérotés
│   └── schema.ts         # Types Kysely
├── middleware/
│   ├── auth.ts           # JWT + rôles
│   ├── rateLimit.ts
│   ├── security.ts       # Helmet + CORS
│   └── validate.ts       # Zod request validation
├── routes/               # Handlers Express minimalistes - logique dans services
└── services/
    ├── portainer.ts      # SEUL fichier avec PORTAINER_API_KEY
    ├── registry.ts       # Docker Hub API v2
    ├── imageVersion.ts   # Normalisation semver
    ├── deployQueue.ts    # File d'attente déploiements
    ├── llm/              # Factory + implementations
    ├── ntfy.ts
    └── scheduler.ts
```

## Frontend (React + Vite + TypeScript)
```
frontend/src/
├── i18n/          # fr.json + en.json - AUCUN texte en dur dans composants
├── stores/        # Zustand : theme + auth uniquement
├── hooks/         # React Query + hooks métier
├── components/    # Composants UI
└── pages/         # Login, Dashboard, Logs, Settings
```

## Flux de données principal
```
Browser → Express API → services/ → Portainer API
                      → SQLite (cache + historique)
                      → LLM (optionnel - désactivé jusqu'à la V2, shared/features.ts)
                      → ntfy (optionnel)
```

## Endpoints Portainer utilisés
| Endpoint | Usage | Sécurité |
|---|---|---|
| `GET /api/system/status` | Version de Portainer, au démarrage puis toutes les 60 s - public, ne valide pas la clé API | - |
| `GET /api/users/me` | Validité de la clé API (401/403 → `auth_failed`), au démarrage puis toutes les 60 s - authentifié, tout rôle | Corps jamais lu |
| `GET /api/endpoints` | Liste des environnements | `stripEnv()` obligatoire |
| `GET /api/endpoints/{id}` | Environnement unique (scan ciblé) | `stripEnv()` obligatoire |
| `GET /api/endpoints/{id}/docker/info` | Architecture/OS de l'environnement (résolution manifest multi-arch) | - |
| `GET /api/endpoints/{id}/docker/containers/json?all=true` | Découverte des stacks (Source 2, primaire) - groupées par `com.docker.compose.project` | Pas de champ `Env` |
| `GET /api/stacks?filters={"EndpointID":X}` | `portainerStackId` (Source 1, secondaire) | `stripEnv()` obligatoire |
| `GET /api/endpoints/{id}/docker/images/{imageId}/json` | Confirmation qu'une image mono-mot ayant échoué contre Docker Hub (401/404) est locale, via `RepoDigests` | `Config.Env` jamais parsé ni transmis |
| `GET /api/stacks/{id}/file` + `PUT /api/stacks/{id}` | Redéploiement (pas d'endpoint `/redeploy`) | - |
| `GET /api/endpoints/{id}/docker/containers/json` | `getContainerDigests()` - Map image → ImageID | `stripEnv()` obligatoire |

## Démarrage (backend/index.ts)
Avant toute tentative de migration ou d'appel à Portainer, `main()` émet des WARN Pino
non-fatals basés uniquement sur la présence de configuration (aucun appel réseau réel) :
- `EXTERNAL_TLS_ENABLED` absent → cookies d'authentification non marqués Secure par défaut
  (et CSP `upgrade-insecure-requests`/HSTS désactivés - voir `backend/middleware/security.ts`)
- `NTFY_URL` absent → notifications désactivées
- `LLM_PLATFORM` renseigné → variables `LLM_*` ignorées (résumés IA désactivés jusqu'à la V2,
  `shared/features.ts`) ; absent → aucun WARN
- `AIRFLOW_URL` absent → scheduler interne utilisé
- `DOCKERHUB_USERNAME` ou `DOCKERHUB_TOKEN` absent → rate limit anonyme Docker Hub

But : rendre visible un service optionnel non configuré même si ShipKeeper échoue
ensuite au démarrage (ex. Portainer injoignable) ou si l'opérateur ne consulte jamais
`GET /api/health/status` (seul endroit où ces services sont vérifiés paresseusement,
sans appel réseau au démarrage non plus).

## Règle architecture
Les routes Express ne contiennent pas de logique métier.
Toute la logique est dans les services.
Les services sont testables indépendamment avec des mocks.
