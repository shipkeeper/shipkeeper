-- notifications.inapp.scan_done n'est plus lue : le toggle in-app « Sondage terminé » est
-- supprimé (aucun code ne le consultait — ni toast ni ntfy). Semée par 0001_initial_schema.sql,
-- donc présente dans toutes les bases existantes.
DELETE FROM preferences WHERE key = 'notifications.inapp.scan_done';
