# ShipKeeper - Schéma de base de données

## Localisation
`/app/data/shipkeeper.db` (dans le volume Docker)
Backups : `/app/data/backups/YYYY-MM-DD_shipkeeper.db` (max 10)

Copie effectuée via l'API native `better-sqlite3` `.backup()` (`backend/db/backup.ts`,
`db/client.ts:backupDatabaseFile`) - pas une copie fichier brute : produit un snapshot
cohérent même si des écritures récentes ne sont encore que dans `-wal` (pas de
`PRAGMA wal_checkpoint` manuel nécessaire). Déclenchée uniquement quand
`DB_BACKUP_BEFORE_MIGRATE=true` (défaut) **ET** qu'il existe au moins une migration en
attente (`hasPendingMigrations()`) - un redémarrage sans changement de schéma ne
consomme pas de slot de rotation. Un fichier par jour, écrasé s'il y a plusieurs
démarrages avec migration en attente le même jour. Rotation : conserve les
`DB_BACKUP_RETENTION` fichiers les plus récents (défaut 10), supprime les plus anciens.
Permissions 0600 appliquées à chaque backup (mêmes données sensibles que la DB
principale). Ignoré sans WARN au tout premier démarrage (aucune DB préexistante à
sauvegarder) ; un échec d'écriture ultérieur est non-fatal (WARN Pino) - ne bloque
jamais le démarrage.

## Tables

### scan_history
| Colonne | Type | Description |
|---|---|---|
| id | INTEGER PK | Auto-increment |
| started_at | DATETIME | Début du sondage |
| finished_at | DATETIME | Fin du sondage |
| environment | TEXT | Nom de l'environnement |
| stacks_total | INTEGER | Stacks analysées |
| updates_found | INTEGER | Mises à jour identifiées |
| errors | INTEGER | Images affichées « Erreur » à la fin du sondage (`countErrorImages` : `imageStatus` sur la vue `buildStacks`, la règle de l'écran), plus les vérifications interrompues par une exception. Avant 2026-11-08 seules ces dernières comptaient |
| envs_offline | INTEGER | Environnements inaccessibles : hors ligne dans Portainer, ou liste des conteneurs/stacks illisible (E022). Seul critère du statut 'error' d'un sondage dans les Logs (`routes/logs.ts`) - des images en échec (`errors`) laissent le sondage en 'success' |
| triggered_by | TEXT | cron / manual / airflow |

### deploy_jobs
Recréée par la migration `0024` (conception B, `docs/dev/design-b-deploy-tracking.md` §3.2 et §4).

| Colonne | Type | Description |
|---|---|---|
| id | TEXT (UUID) | Identifiant du job |
| stack_id | INTEGER | Id Portainer |
| stack_name | TEXT | Nom de la stack |
| environment_id | INTEGER | Id environnement |
| status | TEXT | queued/running/deploying/verifying (actifs) ; success/error/unknown/interrupted (terminaux) |
| digest_before | TEXT | Digest du premier service avant le hissage, écrit avec `put_sent_at` avant l'envoi du PUT |
| error_message | TEXT | Message du résultat : texte fixe par code après le PUT, message du refus avant (jamais exposé en UI) |
| started_at | DATETIME | Création du job |
| finished_at | DATETIME | Fin |
| actor | TEXT | Auteur du hissage (historique écrit par la reprise après redémarrage) |
| result_code | TEXT | Code du résultat (E009, E024, E025, E027, E028 ; E018 à E021 pour un refus avant le PUT), NULL sinon |
| put_sent_at | DATETIME | Écrit et validé **avant** l'envoi du PUT (heure de ShipKeeper, base des échéances, jamais comparée à une date Portainer) ; NULL : rien n'est parti |
| update_date_before | INTEGER | `UpdateDate` de la stack relu avant le PUT (horloge de Portainer), seule référence de la preuve synchrone |
| portainer_mode | TEXT | Issue constatée du PUT : sync/async/unknown, NULL tant qu'il n'a pas répondu ou s'il a été refusé (409, échec Portainer) |
| portainer_deploy_t0 | INTEGER | `DeploymentStatus[0].Time` de la réponse asynchrone (2.41+) |
| verifying_since | DATETIME | Entrée en verifying, base de son échéance |
| notified_at | DATETIME | Notification de fin réservée (écrite juste avant l'envoi) : une seule par job ; terminal sans `notified_at` → envoyée au redémarrage |

Toute fin de job (statut terminal, `deploy_job_services.outcome`, ligne de `deploy_history`) est écrite par
`finishJob` en une transaction, seulement si le job est encore actif.

**Contrainte d'unicité :**
```sql
CREATE UNIQUE INDEX idx_one_active_job_per_stack
ON deploy_jobs(stack_id)
WHERE status IN ('queued', 'running', 'deploying', 'verifying');
```

### deploy_job_services
Instantané par service, écrit avec `put_sent_at` avant le PUT, puis résultat observé (migrations `0024` et `0025`). Suit son job
(`ON DELETE CASCADE`). Clé : `(job_id, container_name)`.

| Colonne | Type | Description |
|---|---|---|
| job_id | TEXT | Référence `deploy_jobs.id` |
| container_name | TEXT | Nom du conteneur, clé d'appariement des relevés |
| compose_service | TEXT | Service compose (informatif, le label peut manquer) |
| container_id_before | TEXT | Id du conteneur avant le PUT |
| image_id_before | TEXT | `ImageID` avant le PUT |
| expects_change | INTEGER | 1 : image à mettre à jour au moment du hissage, seuls ces services prouvent le succès |
| expected_image_id | TEXT | `remote_config_digest` connu, NULL sinon ; comparé à l'`ImageID` seulement si `expected_manifest_digest` est NULL |
| expected_manifest_digest | TEXT | Migration `0025`. `remote_digest` connu, écrit seulement si le conteneur avait un `ImageManifestDescriptor` avant le PUT (containerd image store) : comparé au descripteur du conteneur recréé, jamais à son `ImageID` (manifeste ou index). NULL : famille de la config |
| container_id_after | TEXT | Id relevé à la fin |
| image_id_after | TEXT | `ImageID` relevé à la fin |
| outcome | TEXT | pending/updated/recreated/not_recreated/stopped (informatif, jamais une preuve). `pending` reste en fin de job quand aucun relevé des conteneurs n'a suivi le PUT : suivi du déploiement terminé en error ou unknown (E024 par exemple, `deployQueue.ts:541-544`), ou reprise après redémarrage dont le suivi plante (E027). Aucun code ne lit la colonne ; relevé en fin de job prévu en 1.1 |

### deploy_history
Une ligne par job, écrite une seule fois par `finishJob` (avec le statut terminal du job).

| Colonne | Type | Description |
|---|---|---|
| id | INTEGER PK | Auto-increment (séquence conservée par `0024`) |
| stack_name | TEXT | Nom |
| environment | TEXT | Environnement |
| started_at | DATETIME | Début |
| finished_at | DATETIME | Fin |
| duration_ms | INTEGER | Durée ms |
| status | TEXT | success/error/unknown/interrupted |
| error_message | TEXT | Message du résultat |
| image_before | TEXT | Digest avant |
| image_after | TEXT | Digest du même service au dernier relevé de la vérification |
| actor | TEXT | Auteur du hissage |
| job_id | TEXT | Référence `deploy_jobs.id` |
| updated_at | DATETIME | Historique : complété après coup par l'ancienne vérification différée (avant B), plus écrit |
| updated_by | TEXT | Historique : `'digest-recheck'` (avant B), plus écrit |
| result_code | TEXT | Code du résultat, comme `deploy_jobs.result_code` |

### image_digest_cache
| Colonne | Type | Description |
|---|---|---|
| id | INTEGER PK | Auto-increment |
| image_name | TEXT | ex: library/nginx:latest (clé normalisée repo:tag) |
| environment_id | INTEGER | Id environnement (cache scopé par environnement) |
| local_digest | TEXT | Digest local comparé (ImageManifestDescriptor, ou ImageID pour le repli D2/D4 - voir `local_digest_source`). Ligne de comparaison écrite par un seul chemin, `backend/services/digestCache.ts` (sondage, revérification en arrière-plan, vérification post-déploiement) : même forme pour un même état |
| remote_digest | TEXT | Digest registry |
| semver_latest | TEXT | Dernière version semver |
| llm_summary | TEXT | Résumé LLM |
| checked_at | DATETIME | Dernière vérification |
| cache_stale | BOOLEAN | Digest en attente de re-vérification (ex: après un redéploiement) |
| rate_limited_until | DATETIME | Cooldown après un 429 (migration 0020), tiré de la réponse : `Retry-After` borné à [1 min ; 6 h], sinon pour Docker Hub la fenêtre `w=` de `ratelimit-limit` bornée à [1 h ; 6 h] (6 h sans elle), sinon 1 h (`rateLimitCooldownMs`, `registry.ts`). Tant qu'il court, aucun appel registre hors `forceRefresh` ; passé, `staleRecheck.ts` revérifie la ligne |
| stale_retry_count | INTEGER | Tentatives du cron de re-vérification (backend/services/staleRecheck.ts) - abandon au-delà d'un seuil |
| resolution_status | TEXT ('local'/'unresolved'/'registry_error'/'local_digest_unavailable'/'untracked'/'absent'/NULL) | Confirmation structurelle (Portainer RepoDigests) qu'une image mono-mot ayant échoué contre Docker Hub (401/404 sur library/{image}) est en fait locale - `'local'` est permanent, plus jamais retenté. `'unresolved'` = dangling/digest-only dont le service compose n'a pas pu être remappé (scanner.ts, composeResolver.ts). `'registry_error'` : valeur légale depuis la migration 0011. **Correction (2026-08-03)** : effectivement écrite depuis le commit `ef9423c` (2026-07-23, "câbler ociClient dans getRemoteDigest pour ghcr/gcr/quay") - `backend/services/registry.ts` l'écrit sur le chemin de résolution ghcr/gcr/quay. Le fichier de migration 0011 lui-même n'a pas été modifié (règle du projet : ne jamais modifier une migration existante) ; cette note documente l'écart plutôt que de corriger le commentaire in-place. `'local_digest_unavailable'` : valeur légale depuis la migration 0015 - garde-fou de dernier recours écrit uniquement par `routes/stacks.ts` (chemin de lecture, pas le scanner) quand ni `ImageManifestDescriptor` ni le repli ImageID/`remote_config_digest` (voir plus bas) ne permettent de conclure sur un hôte sans containerd image store. NULL = pas encore confirmé, retenté normalement. Voir les notes internes. `'absent'` : valeur légale depuis la migration 0022 (table recréée) - le registre a répondu que le dépôt ou le tag n'existe pas, ou en refuse l'accès sans identifiants valides (`ociClient.ts` : `not-found`, `access-denied`). « Non surveillée », revérifiée seulement après 7 jours ou un redémarrage (`ABSENT_RECHECK_MS`, `registry.ts`), effacée par le succès suivant (`setCachedDigest`), comme `'registry_error'` depuis le 2026-11-09 (avant, une image restait « Erreur » après un succès). |
| raw_image | TEXT | Ajoutée par la migration 0011, nullable, sans backfill. Non encore lue/écrite par le code applicatif. |
| image_id | TEXT | Ajoutée par la migration 0011, nullable, sans backfill. Non encore lue/écrite par le code applicatif - stabilité de `service.imageId` non vérifiée avant usage en comparaison d'égalité. |
| resolved_registry | TEXT ('dockerhub'/'ghcr'/'gcr'/'quay'/'local'/'untracked'/NULL) | Ajoutée par la migration 0011. **Correction (2026-07-25)** : le commentaire de la migration 0011 (lignes 27-30) affirme que cette colonne n'est "pas encore lue ni écrite par le code applicatif" - c'est devenu faux depuis le commit `30f8026` : `backend/services/scanner.ts:109` l'écrit (`'local'`, 4e argument de `setResolutionStatus`) sur le chemin de résolution des images dangling. Le fichier de migration lui-même n'a pas été modifié (règle du projet : ne jamais modifier une migration existante) ; cette note documente l'écart plutôt que de corriger le commentaire in-place. |
| remote_config_digest | TEXT | Ajoutée par la migration 0015. `config.digest` du manifeste platform-spécifique déjà résolu par `ociClient.ts` - champ requis par la spec OCI image-spec, content-addressable (identique quel que soit le registre). Toujours peuplé par le scanner dès qu'une résolution OCI réussit, sur les 4 registres. Nullable, sans backfill. Voir rapport d'investigation host-c du 2026-08-21 et notes internes. |
| local_digest_source | TEXT ('manifest'/'config'/NULL) | Ajoutée par la migration 0015. Traçabilité de la provenance du digest local comparé - `'manifest'` = `ImageManifestDescriptor` (chemin historique, hôtes avec containerd image store), `'config'` = repli `ImageID` local vs `remote_config_digest` (hôtes sans containerd image store, ex. host-c, `overlay2`). Écrite uniquement par `routes/stacks.ts` sur le chemin de repli - jamais sur le chemin `ImageManifestDescriptor` (D2 : zéro régression). NULL = aucune comparaison n'a encore utilisé l'un ou l'autre chemin. |
| last_fetch_error | TEXT ('failed'/'rate_limited'/NULL) | Ajoutée par la migration 0020. Dernier échec de résolution registre, effacé par le succès suivant (`setCachedDigest`). `'failed'` (réseau, 5xx, anomalie) : revérifié par le cron `staleRecheck.ts` avec un espacement progressif borné (`fetch_failure_count`) et au sondage suivant ; `'rate_limited'` (429) : revérifié dès que `rate_limited_until` est passé. Lu par `GET /api/stacks` pour afficher la cause, y compris sur le repli D2/D4 qui n'interroge pas le registre : « Erreur » sans donnée exploitable ; pour `'failed'` ou `'rate_limited'` avec un digest précédent, statut calculé conservé et indication secondaire datée (`remote_checked_at`). Les digests distants de la ligne restent ceux du dernier succès. Les échecs déterministes restent `resolution_status = 'registry_error'` |
| remote_checked_at | DATETIME | Ajoutée par la migration 0021. Heure de la dernière réponse valide du registre, écrite seulement par `setCachedDigest` - contrairement à `checked_at`, jamais avancée par un échec. Date la donnée encore comparée pendant une limite de débit (« Limite de débit, données du 07/11 14:02 »). Rattrapage approché à la migration : `checked_at` des lignes qui portaient un digest distant |
| fetch_failure_count | INTEGER | Ajoutée par la migration 0022 (table recréée), 0 par défaut. Échecs passagers consécutifs (`'failed'`), remis à 0 par un succès (`setCachedDigest`) ou un verdict (`setResolutionStatus`). Espacement des revérifications par `staleRecheck.ts` : 5 min après le premier échec, doublé à chaque échec, borné à 6 h (`failedRetryDelayMs`), compté depuis `checked_at` |
| registry_error_reason | TEXT ('redirect-refused'/NULL) | Ajoutée par la migration 0023. Cause d'un `resolution_status = 'registry_error'` autre que l'accès refusé habituel : `'redirect-refused'`, le registre a répondu par une redirection (3xx), jamais suivie (`ociClient.ts`) - affichée « Redirection refusée par sécurité » (E023). Écrite par `setResolutionStatus`, remise à NULL par tout autre verdict et par `setCachedDigest`. |
| remote_tag_digest | TEXT | Ajoutée par la migration 0023, sans rattrapage. `Docker-Content-Digest` de ce que désigne le tag au dernier succès (index d'une image multi-arch, ou son manifeste unique), écrit seulement par `setCachedDigest` avec `remote_digest`/`remote_config_digest`. « HEAD d'abord » (`ociClient.ts`) : un HEAD du tag qui renvoie la même empreinte réutilise `remote_digest` et `remote_config_digest` sans GET (un HEAD n'est pas compté comme un pull par Docker Hub). Ignorée quand `remote_digest` est NULL (ligne réécrite par un verdict). NULL : prochaine résolution par GET complet. |

**Note** : `has_update` a existé mais a été supprimé (migration 0007) - colonne write-only jamais lue par aucune route ni logique applicative ; `hasUpdate` est toujours recalculé à la volée en comparant `local_digest`/`remote_digest`. Voir les notes internes.

### users
| Colonne | Type | Description |
|---|---|---|
| id | TEXT (UUID) | Identifiant |
| username | TEXT UNIQUE | Nom d'utilisateur |
| password_hash | TEXT | Hash scrypt, `scrypt$N$r$p$sel$haché` (ancien format `sel:haché` réécrit à la connexion) |
| role | TEXT | admin/operator/viewer |
| created_at | DATETIME | Création |
| updated_at | DATETIME | Modification |

### user_sessions
| Colonne | Type | Description |
|---|---|---|
| id | TEXT (UUID) | Identifiant session |
| user_id | TEXT | Référence user |
| refresh_token | TEXT UNIQUE | Token opaque hashé |
| created_at | DATETIME | Création |
| expires_at | DATETIME | Expiration 8h |
| revoked_at | DATETIME | Révocation |

### preferences
| Colonne | Type | Description |
|---|---|---|
| key | TEXT PK | Clé |
| value | TEXT | Valeur JSON |
| updated_at | DATETIME | Modification |

Exemples de clés : `notifications.ntfy.enabled`,
`scheduler.cron`, `logs.retention_days`, `llm.platform`, `llm.model`
