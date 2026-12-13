-- Dernier échec de résolution registre d'une image, effacé par le succès suivant (setCachedDigest).
-- Jusqu'ici un échec ne laissait aucune trace dans la ligne : le sondage y écrivait des digests
-- null, et sur un hôte sans ImageManifestDescriptor (repli D2/D4, rien n'est redemandé au registre
-- à la lecture) l'image s'affichait « Non surveillée » au lieu de « Erreur » - cas réel : 429 GHCR
-- du 2026-11-01 à 23:02 sur immich-server:v3.3.5, environnement 7.
-- 'failed' : réseau, 5xx, anomalie - revérifié au sondage suivant.
-- 'rate_limited' : 429 - revérifié dès que rate_limited_until est passé.
-- Les échecs déterministes (authentification, challenge malformé) restent
-- resolution_status = 'registry_error'. Colonne nullable, aucun rattrapage : NULL = aucun échec connu.
ALTER TABLE image_digest_cache ADD COLUMN last_fetch_error TEXT CHECK (last_fetch_error IN ('failed', 'rate_limited'));
