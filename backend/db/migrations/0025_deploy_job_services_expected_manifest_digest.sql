-- Famille de digest de l'image attendue après un hissage (conception B, §3.1 ; banc réel test-vm du 2026-12-06).
--
-- Sur un hôte en containerd image store (Docker 29), l'ImageID d'un conteneur est le digest de ce que le tag désignait
-- au tirage : le manifeste d'une image simple, l'index d'une image multi-architecture. Il n'égale jamais
-- remote_config_digest (expected_image_id), et un hissage réussi y finissait en unknown E009. L'attendu y est le
-- remote_digest (manifeste de la plateforme), comparé à ImageManifestDescriptor.digest du conteneur recréé.
--
-- expected_manifest_digest : remote_digest connu au moment du hissage, écrit seulement quand le conteneur avait un
-- ImageManifestDescriptor avant le PUT (famille du manifeste). NULL : famille de la config, l'ImageID est comparé à
-- expected_image_id. Persisté pour que la famille survive à un redémarrage (reprise de verifying).
--
-- Instantanés existants : NULL, soit la règle d'avant cette migration (aucune donnée inventée).

ALTER TABLE deploy_job_services ADD COLUMN expected_manifest_digest TEXT;
