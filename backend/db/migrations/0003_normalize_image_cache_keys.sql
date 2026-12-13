-- Copier local_digest/has_update des entrées brutes vers leurs équivalents library/
-- (au cas où l'entrée library/ existe mais a un local_digest vide)
UPDATE image_digest_cache
SET local_digest = (
  SELECT local_digest FROM image_digest_cache b
  WHERE b.image_name = SUBSTR(image_digest_cache.image_name, 9)
  AND b.local_digest IS NOT NULL AND b.local_digest != ''
),
has_update = (
  SELECT has_update FROM image_digest_cache b
  WHERE b.image_name = SUBSTR(image_digest_cache.image_name, 9)
)
WHERE image_name LIKE 'library/%'
AND (local_digest IS NULL OR local_digest = '');

-- Supprimer les entrées brutes dupliquées (non normalisées)
DELETE FROM image_digest_cache
WHERE image_name NOT LIKE 'library/%'
AND EXISTS (
  SELECT 1 FROM image_digest_cache b
  WHERE b.image_name = 'library/' || image_digest_cache.image_name
);
