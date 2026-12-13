# Maintenance des seuils de compatibilité Portainer

Procédure à suivre **à chaque release de ShipKeeper**, et dès que Portainer publie une nouvelle
ligne de version. Les deux seuils vivent dans `backend/services/portainerCompatibility.ts` ; leur
effet est décrit dans `docs/portainer-compatibility.md`.

| Seuil | Constante | Effet | Fréquence de mise à jour |
|---|---|---|---|
| Compatibilité | `PORTAINER_MIN_COMPATIBLE_VERSION` (2.27.0) | En dessous : hissage refusé (409 `E003`), bandeau rouge | Rare : seulement si la plage vérifiée change |
| Maintenance | `PORTAINER_SUPPORT_LINES` | Ligne en fin de support : WARN, bandeau ambre, aucun blocage | À chaque release |

## 1. Liste de maintenance (à chaque release)

1. Relever <https://docs.portainer.io/start/lifecycle> : tableaux « Current releases » et « Older
   releases that are no longer supported or maintained ».
2. Dans `PORTAINER_SUPPORT_LINES` :
   - ajouter chaque ligne **publiée** depuis le dernier relevé, avec sa fin de support au format
     `AAAA-MM` et son type (`// LTS` ou `// STS`) ;
   - corriger une date de fin de support modifiée par Portainer ;
   - ne pas ajouter les lignes « Planned releases » : leurs dates sont indicatives, et une
     version plus récente que la dernière ligne listée est déjà considérée comme maintenue ;
   - garder les lignes expirées (traçabilité) ; celles antérieures au seuil de compatibilité
     peuvent être retirées.
3. Mettre à jour la date de vérification dans le commentaire au-dessus de la liste.
4. Adapter `backend/__tests__/services/portainerCompatibility.test.ts` (date figée `NOW`,
   lignes maintenues attendues) et `docs/portainer-compatibility.md` si l'exemple de réponse
   cite des lignes devenues expirées.

## 2. Seuil de compatibilité (si la plage vérifiée change)

Le seuil est la borne basse de la plage sur laquelle la sémantique de `PUT /api/stacks/{id}` a
été vérifiée (`docs/portainer-compatibility.md`, « Sémantique du redéploiement »). Pour chaque
nouvelle ligne publiée :

1. Relire dans le code source de la nouvelle version `api/http/handler/stacks/stack_update.go`
   (remplacement de `Env`, `Option.Prune`, détachement Git) et le format de `GET /api/stacks/{id}`.
2. Vérifier que les deux appels de la vérification existent toujours avec la même politique
   d'accès : `/api/system/status` en `PublicAccess`, réponse `{ Version, InstanceID }`
   (`api/http/handler/system/handler.go`, `api/portainer.go`) ; `/api/users/me` en
   `AuthenticatedAccess` (`api/http/handler/users/handler.go`).
3. Si une version casse la sémantique : corriger le code, ou relever
   `PORTAINER_MIN_COMPATIBLE_VERSION` avec la justification en commentaire, puis
   `npm run docs:errors` (le texte de `E003` reprend la constante) et mettre à jour
   spécification interne (« Compatibilité Portainer »).

## 3. Lien avec la matrice CI (à venir)

Ces vérifications reposent aujourd'hui sur la lecture du code source et sur des tests avec mocks.
Le futur `ci.yml` doit les rejouer contre de vrais Portainer (images officielles
`portainer/portainer-ce:<version>`), avec une matrice dérivée de ces constantes :

| Entrée de la matrice | Source | Attendu |
|---|---|---|
| Version minimale | `PORTAINER_MIN_COMPATIBLE_VERSION` | état `ok`, hissage sans perte d'état |
| Chaque LTS maintenue | `PORTAINER_SUPPORT_LINES`, lignes `// LTS` non expirées | état `ok`, hissage sans perte d'état |
| Dernière version publiée | tag le plus récent | état `ok`, hissage sans perte d'état |
| Version sous le seuil | une version `< PORTAINER_MIN_COMPATIBLE_VERSION` | état `too_old`, `409 E003`, aucun `PUT` |
| Clé API invalide | n'importe quelle version de la matrice | état `auth_failed` |

« Sans perte d'état » : après hissage, `Env`, `Option.Prune` et le rattachement Git de la stack
sont inchangés. Quand cette CI existe, l'étape 2 se réduit à ajouter la nouvelle ligne à la
matrice et à lire le résultat.

## Checklist de release

- [ ] Lifecycle relevé, `PORTAINER_SUPPORT_LINES` et date de vérification à jour
- [ ] Tests de `portainerCompatibility` adaptés et verts
- [ ] Nouvelles lignes vérifiées (étape 2), seuil inchangé ou relevé avec justification
- [ ] `npm run docs:errors` si le seuil a changé
