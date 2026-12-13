-- Conception B (docs/dev/design-b-deploy-tracking.md, §3.2, §3.5 et §4) : états du suivi d'un hissage,
-- instantané par service, et toutes les colonnes dont les étapes 3 et 4 ont besoin (suivi, reprise au
-- démarrage, notification unique), pour ne pas recréer ces tables une seconde fois.
--
-- SQLite ne modifie pas un CHECK existant : deploy_jobs et deploy_history sont recréées (nouvelle table,
-- copie, suppression, renommage). Aucune table ne référence deploy_jobs ni deploy_history avant cette
-- migration (deploy_history.job_id est un TEXT sans clé étrangère), et leur seul index est
-- idx_one_active_job_per_stack, recréé plus bas.
--
-- Reprise des lignes existantes :
--   deploy_jobs, statut et autres colonnes copiés tels quels, sauf :
--     success + verifying = 1 (vérification coupée, jamais conclue) : unknown, result_code E027 ;
--     pending (jamais écrit par le code) : interrupted ;
--   result_code NULL partout ailleurs : la cause d'un résultat d'avant B n'est pas connue, aucun code n'est
--   inventé ;
--   notified_at = finished_at (à défaut started_at) pour toute ligne terminale : la notification de ces jobs
--   est déjà partie, la reprise de l'étape 4 ne doit pas la renvoyer ; NULL pour queued et running ;
--   put_sent_at, update_date_before, portainer_mode, portainer_deploy_t0, verifying_since, actor : NULL
--   (aucune source pour les reconstituer) ;
--   deploy_history, lignes copiées avec leur id, sauf la ligne d'un job success + verifying = 1, passée en
--   unknown E027 comme son job ; la séquence AUTOINCREMENT est conservée (aucun id réattribué après une purge).
--
-- Colonnes de deploy_jobs ajoutées :
--   actor               : auteur du hissage, nécessaire à l'historique écrit par la reprise après redémarrage
--                         (étape 4), où l'acteur de la requête n'est plus en mémoire ;
--   result_code         : code E0xx du résultat (E009, E018 à E021, E024, E025, E027, E028) ;
--   put_sent_at         : heure de ShipKeeper, écrite et validée avant l'envoi du PUT : base des échéances de
--                         deploying, jamais comparée à une date de Portainer ;
--   update_date_before  : UpdateDate (secondes Unix, horloge de Portainer) relu juste avant le PUT ;
--   portainer_mode      : issue constatée du PUT, sync (200 sans Status 3), async (200 avec Status 3) ou
--                         unknown (délai, coupure, erreur sans corps Portainer) ; NULL tant que le PUT n'a pas
--                         répondu. Choisit l'échéance de deploying à la reprise, et sert aux journaux de fin ;
--   portainer_deploy_t0 : DeploymentStatus[0].Time de la réponse asynchrone (horloge de Portainer), qui
--                         identifie notre déploiement ;
--   verifying_since     : heure de ShipKeeper de l'entrée en verifying, base de l'échéance de vérification ;
--   notified_at         : notification et historique écrits une fois (étape 4).
--
-- Colonnes écartées, avec leur justification :
--   verifying (existante) : supprimée, remplacée par l'état verifying ;
--   échéances de deploying et de verifying : calculées (put_sent_at + délai du mode, verifying_since +
--     DEPLOY_TIMEOUT_SECONDS), jamais stockées en double ;
--   version de Portainer au moment du job : contrôle croisé du mode, journalisé seulement (§3.3) ;
--   relevés des conteneurs pendant verifying : gardés en mémoire ; après un redémarrage, la fenêtre de 10 s
--     repart, ce qui ne peut que retarder un succès, jamais en créer un ;
--   raison de la décision (DecisionReason) : journaux seulement (§3.7) ;
--   updated_at : l'API dérive updatedAt de finished_at et started_at, comme aujourd'hui.
--
-- deploy_job_services : clé (job_id, container_name). Le nom de conteneur est unique sur un hôte Docker et
-- c'est lui qui apparie l'instantané aux relevés ; compose_service reste informatif et nullable, le label
-- com.docker.compose.service pouvant manquer (DiscoveredService.composeService est facultatif).

CREATE TABLE deploy_history_new (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  stack_name    TEXT NOT NULL,
  environment   TEXT NOT NULL,
  started_at    DATETIME NOT NULL,
  finished_at   DATETIME,
  duration_ms   INTEGER,
  status        TEXT NOT NULL CHECK (status IN ('success', 'error', 'unknown', 'interrupted')),
  error_message TEXT,
  image_before  TEXT,
  image_after   TEXT,
  actor         TEXT,
  job_id        TEXT,
  updated_at    DATETIME,
  updated_by    TEXT,
  result_code   TEXT CHECK (result_code GLOB 'E[0-9][0-9][0-9]')
);

INSERT INTO deploy_history_new (
  id, stack_name, environment, started_at, finished_at, duration_ms, status, error_message,
  image_before, image_after, actor, job_id, updated_at, updated_by, result_code
)
SELECT
  h.id, h.stack_name, h.environment, h.started_at, h.finished_at, h.duration_ms,
  CASE WHEN j.id IS NOT NULL THEN 'unknown' ELSE h.status END,
  h.error_message, h.image_before, h.image_after, h.actor, h.job_id, h.updated_at, h.updated_by,
  CASE WHEN j.id IS NOT NULL THEN 'E027' ELSE NULL END
FROM deploy_history h
LEFT JOIN deploy_jobs j ON j.id = h.job_id AND j.status = 'success' AND j.verifying = 1;

DELETE FROM sqlite_sequence WHERE name = 'deploy_history_new';

INSERT INTO sqlite_sequence (name, seq)
SELECT 'deploy_history_new', seq FROM sqlite_sequence WHERE name = 'deploy_history';

DROP TABLE deploy_history;

ALTER TABLE deploy_history_new RENAME TO deploy_history;

CREATE TABLE deploy_jobs_new (
  id                  TEXT PRIMARY KEY,
  stack_id            INTEGER NOT NULL,
  stack_name          TEXT NOT NULL,
  environment_id      INTEGER NOT NULL,
  status              TEXT NOT NULL CHECK (status IN ('queued', 'running', 'deploying', 'verifying', 'success', 'error', 'unknown', 'interrupted')),
  digest_before       TEXT,
  error_message       TEXT,
  started_at          DATETIME,
  finished_at         DATETIME,
  actor               TEXT,
  result_code         TEXT CHECK (result_code GLOB 'E[0-9][0-9][0-9]'),
  put_sent_at         DATETIME,
  update_date_before  INTEGER,
  portainer_mode      TEXT CHECK (portainer_mode IN ('sync', 'async', 'unknown')),
  portainer_deploy_t0 INTEGER,
  verifying_since     DATETIME,
  notified_at         DATETIME
);

INSERT INTO deploy_jobs_new (
  id, stack_id, stack_name, environment_id, status, digest_before, error_message, started_at, finished_at,
  result_code, notified_at
)
SELECT
  id, stack_id, stack_name, environment_id,
  CASE
    WHEN status = 'success' AND verifying = 1 THEN 'unknown'
    WHEN status = 'pending' THEN 'interrupted'
    ELSE status
  END,
  digest_before, error_message, started_at, finished_at,
  CASE WHEN status = 'success' AND verifying = 1 THEN 'E027' ELSE NULL END,
  CASE
    WHEN status IN ('queued', 'running') THEN NULL
    ELSE COALESCE(finished_at, started_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  END
FROM deploy_jobs;

DROP TABLE deploy_jobs;

ALTER TABLE deploy_jobs_new RENAME TO deploy_jobs;

CREATE UNIQUE INDEX idx_one_active_job_per_stack
ON deploy_jobs(stack_id)
WHERE status IN ('queued', 'running', 'deploying', 'verifying');

CREATE TABLE deploy_job_services (
  job_id              TEXT NOT NULL REFERENCES deploy_jobs(id) ON DELETE CASCADE,
  container_name      TEXT NOT NULL,
  compose_service     TEXT,
  container_id_before TEXT NOT NULL,
  image_id_before     TEXT NOT NULL,
  expects_change      INTEGER NOT NULL CHECK (expects_change IN (0, 1)),
  expected_image_id   TEXT,
  container_id_after  TEXT,
  image_id_after      TEXT,
  outcome             TEXT NOT NULL DEFAULT 'pending'
    CHECK (outcome IN ('pending', 'updated', 'recreated', 'not_recreated', 'stopped')),
  PRIMARY KEY (job_id, container_name)
)
