import { Generated, ColumnType } from 'kysely'
import type { ImageOriginKind } from '../services/imageOrigin'

export interface ScanHistoryTable {
  id: Generated<number>
  started_at: string
  finished_at: string | null
  environment: string
  stacks_total: number
  updates_found: number
  errors: number
  envs_offline: number
  triggered_by: 'cron' | 'manual' | 'airflow'
  actor: string | null
}

// Statuts d'un job de hissage (migration 0024, docs/dev/design-b-deploy-tracking.md §3.2). Fenêtre « hissage
// en cours » (idx_one_active_job_per_stack, refus DEPLOY_IN_PROGRESS) : queued, running, deploying, verifying.
export type DeployJobStatus = 'queued' | 'running' | 'deploying' | 'verifying' | 'success' | 'error' | 'unknown' | 'interrupted'

export interface DeployJobsTable {
  id: string
  stack_id: number
  stack_name: string
  environment_id: number
  status: DeployJobStatus
  digest_before: string | null
  error_message: string | null
  started_at: string | null
  finished_at: string | null
  // Colonnes ajoutées par la migration 0024, toutes nullables, sans valeur reconstituée pour les lignes
  // d'avant (sauf result_code E027 et notified_at, voir l'en-tête de 0024).
  // Auteur du hissage : historique écrit par la reprise après redémarrage.
  actor: string | null
  // Code E0xx du résultat ; NULL pour un succès et pour les résultats d'avant B.
  result_code: string | null
  // Heure de ShipKeeper, validée avant l'envoi du PUT : base des échéances, jamais comparée à Portainer.
  put_sent_at: string | null
  // UpdateDate (secondes Unix, horloge de Portainer) relu juste avant le PUT.
  update_date_before: number | null
  // Issue constatée du PUT ; NULL tant qu'il n'a pas répondu.
  portainer_mode: 'sync' | 'async' | 'unknown' | null
  // DeploymentStatus[0].Time de la réponse asynchrone (horloge de Portainer).
  portainer_deploy_t0: number | null
  // Heure de ShipKeeper de l'entrée en verifying.
  verifying_since: string | null
  // Notification et historique écrits une fois.
  notified_at: string | null
}

// Instantané d'un service avant le PUT, puis son observation (migration 0024). Clé (job_id, container_name).
export interface DeployJobServicesTable {
  job_id: string
  container_name: string
  compose_service: string | null
  container_id_before: string
  image_id_before: string
  // 1 : image à mettre à jour au moment du hissage (local ≠ remote), le seul service attendu.
  expects_change: 0 | 1
  // remote_config_digest connu au moment du hissage, sinon NULL.
  expected_image_id: string | null
  // Ajoutée par la migration 0025. remote_digest connu au moment du hissage, écrit seulement quand le conteneur avait
  // un ImageManifestDescriptor avant le PUT (famille du manifeste, containerd image store) ; NULL : famille de la
  // config (ImageID contre expected_image_id).
  expected_manifest_digest: string | null
  container_id_after: string | null
  image_id_after: string | null
  outcome: ColumnType<
    'pending' | 'updated' | 'recreated' | 'not_recreated' | 'stopped',
    'pending' | 'updated' | 'recreated' | 'not_recreated' | 'stopped' | undefined,
    'pending' | 'updated' | 'recreated' | 'not_recreated' | 'stopped'
  >
}

export interface DeployHistoryTable {
  id: Generated<number>
  stack_name: string
  environment: string
  started_at: string
  finished_at: string | null
  duration_ms: number | null
  // 'unknown' ajouté par la migration 0024.
  status: 'success' | 'error' | 'unknown' | 'interrupted'
  error_message: string | null
  image_before: string | null
  image_after: string | null
  actor: string | null
  job_id: string | null
  updated_at: string | null
  updated_by: string | null
  // Ajouté par la migration 0024 : code E0xx du résultat, NULL pour un succès et avant B.
  result_code: string | null
}

export interface ImageDigestCacheTable {
  id: Generated<number>
  image_name: string
  environment_id: number
  local_digest: string | null
  remote_digest: string | null
  semver_latest: string | null
  llm_summary: string | null
  checked_at: string | null
  cache_stale: ColumnType<number, number, number>
  rate_limited_until: string | null
  stale_retry_count: ColumnType<number, number, number>
  // Mirrors the SQL CHECK constraint, extended by migration 0011 (CHECK (resolution_status
  // IN ('local', 'unresolved', 'registry_error'))). 'local' means a confirmed
  // locally-built image (registry.ts's setResolutionStatus()); 'unresolved' means a
  // dangling/digest-only image whose compose service mapping could not be determined
  // (scanner.ts's resolutionAttempted && !resolved fallback, composeResolver.ts) - also
  // written via setResolutionStatus(). 'registry_error' means a deterministic OCI
  // resolution failure (auth-failed/malformed-challenge from ociClient.ts) - not yet
  // written by any code path as of migration 0011. NULL is "not yet resolved either way".
  // Extended by migration 0015 with 'local_digest_unavailable' - the D4 last-resort
  // guard written by routes/stacks.ts when neither ImageManifestDescriptor nor the
  // ImageID/remote_config_digest fallback can produce a comparable local digest.
  // Extended by migration 0016 with 'untracked' - permanent verdict for an oci-generic
  // host whose resolved IP fell in a blocked range (SSRF guard, hostGuard.ts), written by
  // applyOciDigestResult (registry.ts) via setResolutionStatus().
  // Extended by migration 0022 with 'absent' - the registry answered that the repository/tag
  // does not exist or refused it without valid credentials (ociClient.ts 'not-found' /
  // 'access-denied'); re-checked only after ABSENT_RECHECK_MS or a restart (registry.ts).
  resolution_status: 'local' | 'unresolved' | 'registry_error' | 'local_digest_unavailable' | 'untracked' | 'absent' | null
  // Added by migration 0011, nullable, no backfill - written once going forward by
  // setCachedDigest()/setResolutionStatus() (not yet wired as of 0011). raw_image is the
  // verbatim image reference; image_id mirrors service.imageId as-is (see
  // the internal notes for the unverified stability caveat on that value).
  raw_image: string | null
  image_id: string | null
  // Added by migration 0011, diagnostic-only as of that migration (not yet read or
  // written by any application code). Mirrors the SQL CHECK, which enumerates the same
  // values as ImageOriginKind by string literal rather than importing it (SQL can't
  // import TypeScript types) - keep both in sync by hand if ImageOriginKind changes.
  resolved_registry: ImageOriginKind | null
  // Added by migration 0015. config.digest of the platform-specific manifest already
  // resolved by ociClient.ts - content-addressable per the OCI image-spec (required
  // field), so identical across registries by construction. Always populated on a
  // successful OCI resolution, regardless of host/registry (see the internal notes
  // for why this doesn't need per-registry validation). Nullable, no backfill.
  remote_config_digest: string | null
  // Added by migration 0015. Traces which local digest source fed the last comparison -
  // 'manifest' for ImageManifestDescriptor (Portainer containers/json, historical path,
  // unchanged), 'config' for the ImageID-vs-remote_config_digest fallback (hosts without
  // containerd image store, e.g. host-c). NULL until a comparison has used one.
  local_digest_source: 'manifest' | 'config' | null
  // Added by migration 0020. Last registry resolution failure, cleared by the next success
  // (setCachedDigest). 'failed' (network/5xx/anomaly) is retried by staleRecheck.ts on a growing
  // delay (fetch_failure_count) and at the next scan, 'rate_limited' (429) once rate_limited_until
  // has passed. Deterministic failures stay in resolution_status
  // ('registry_error').
  last_fetch_error: 'failed' | 'rate_limited' | null
  // Added by migration 0021. Time of the last valid registry answer (setCachedDigest only) -
  // unlike checked_at, never moved by a failure. Dates the last known digest still compared
  // during a rate limit.
  remote_checked_at: string | null
  // Added by migration 0022. Consecutive transient failures ('failed'), reset by a success or a
  // verdict - spaces out staleRecheck.ts's retries (failedRetryDelayMs).
  fetch_failure_count: ColumnType<number, number | undefined, number>
  // Added by migration 0023. Docker-Content-Digest of what the tag pointed to at the last success
  // (index, or single manifest), written with remote_digest/remote_config_digest by setCachedDigest
  // only. Compared by HEAD before any GET (ociClient.ts, OciKnownDigests).
  remote_tag_digest: string | null
  // Added by migration 0023. Cause of a 'registry_error' other than the usual access refusal:
  // 'redirect-refused' (a 3xx, never followed - ociClient.ts). Written by setResolutionStatus,
  // cleared by any other verdict and by setCachedDigest.
  registry_error_reason: 'redirect-refused' | null
}

export interface UsersTable {
  id: string
  username: string
  password_hash: string
  role: 'admin' | 'operator' | 'viewer'
  created_at: Generated<string>
  updated_at: Generated<string>
  credentials_changed_at: number | null
  failed_login_attempts: Generated<number>
  next_attempt_at: number | null
}

export interface UserSessionsTable {
  id: string
  user_id: string
  refresh_token: string
  created_at: Generated<string>
  expires_at: string
  revoked_at: string | null
}

export interface PreferencesTable {
  key: string
  value: string
  updated_at: Generated<string>
}

export interface DB {
  scan_history: ScanHistoryTable
  deploy_jobs: DeployJobsTable
  deploy_history: DeployHistoryTable
  deploy_job_services: DeployJobServicesTable
  image_digest_cache: ImageDigestCacheTable
  users: UsersTable
  user_sessions: UserSessionsTable
  preferences: PreferencesTable
}
