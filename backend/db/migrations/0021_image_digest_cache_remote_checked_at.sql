-- Heure de la dernière réponse valide du registre (digest obtenu), écrite seulement par
-- setCachedDigest. checked_at ne convient pas : un échec réseau l'avance (persistFetchFailure).
-- Sert à dater la donnée encore comparée pendant une limite de débit (429) : « Limite de débit,
-- données du 07/11 14:02 », statut calculé conservé au lieu de « Erreur ».
-- Rattrapage approché : checked_at pour les lignes qui portent déjà un digest distant.
ALTER TABLE image_digest_cache ADD COLUMN remote_checked_at TEXT;

UPDATE image_digest_cache
SET remote_checked_at = checked_at
WHERE remote_digest IS NOT NULL OR remote_config_digest IS NOT NULL;
