-- Empreinte de ce que désigne le tag au dernier succès (Docker-Content-Digest de l'index d'une image
-- multi-arch, ou de son manifeste unique), écrite seulement par setCachedDigest avec remote_digest et
-- remote_config_digest. « HEAD d'abord » (ociClient.ts) : un HEAD du tag qui renvoie la même
-- empreinte réutilise les empreintes de plateforme et de config en cache, sans GET - un HEAD n'est
-- pas compté comme un pull par Docker Hub. NULL : prochaine résolution par GET complet.
-- Pas de rattrapage : l'empreinte de l'index n'a jamais été conservée.
ALTER TABLE image_digest_cache ADD COLUMN remote_tag_digest TEXT;

-- Cause d'un resolution_status = 'registry_error' quand elle n'est pas l'accès refusé habituel :
-- 'redirect-refused', le registre a répondu par une redirection (3xx), jamais suivie (ociClient.ts) -
-- affichée « Redirection refusée par sécurité » (E023) plutôt que « Accès refusé par le registre ».
-- Écrite par setResolutionStatus, remise à NULL par tout autre verdict et par setCachedDigest.
ALTER TABLE image_digest_cache ADD COLUMN registry_error_reason TEXT CHECK (registry_error_reason IN ('redirect-refused'));
