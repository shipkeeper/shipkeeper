# ShipKeeper - Stratégie de branches

## Structure
```
main          ← releases stables uniquement (tags v*)
└── develop   ← intégration des phases terminées
    ├── feat/phase-0-foundation
    ├── feat/phase-1-auth
    ├── feat/phase-2-portainer
    ├── feat/phase-3-deploy
    ├── feat/phase-4-notifications
    ├── feat/phase-5a-frontend
    ├── feat/phase-5b-e2e
    └── feat/phase-6-docs
```

## Règles de protection GitHub

### main
- Require PR before merging
- Require CI to pass (lint + typecheck + test)
- Require branches up to date before merge
- No force push
- No direct commits

### develop
- Require CI to pass
- No force push

## Flux par phase
```
1. /new-phase → crée feat/phase-N depuis develop
2. Claude Code développe + committe sur feat/phase-N
3. /test-phase → valide et committe
4. /security-check → valide et committe
5. /new-phase suivante → merge feat/phase-N dans develop automatiquement
```

## Releases
```
develop → main : PR manuelle après Phase 6 complète
Tag v1.0.0 → déclenche GitHub Actions → image Docker + GitHub Release
```

## Convention de commits (Conventional Commits)
- feat: nouvelle fonctionnalité
- fix: correction de bug
- chore: tâche technique (config, deps, migration)
- docs: documentation
- test: ajout/modification de tests
- refactor: refactorisation sans changement de comportement
- security: correction ou validation sécurité
- ci: configuration CI/CD
