-- notifications.ntfy.url et notifications.ntfy.topic ne sont plus lues : serveur et topic
-- viennent uniquement de NTFY_URL / NTFY_TOPIC (backend/services/ntfy.ts). Aucune migration
-- ne les semait, mais PUT /api/settings/notifications les écrivait (valeurs vides) à chaque
-- bascule du toggle ntfy — d'où des lignes résiduelles dans les bases existantes.
-- notifications.ntfy.enabled reste : c'est la préférence utilisateur d'envoi.
DELETE FROM preferences WHERE key IN ('notifications.ntfy.url', 'notifications.ntfy.topic');
