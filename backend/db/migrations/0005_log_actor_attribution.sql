-- Attribution de l'auteur pour la page Logs. Colonne dénormalisée (pas de FK
-- vers users, même logique que deploy_history.stack_name) : les entrées
-- existantes restent NULL, on n'invente pas un historique qu'on n'a pas.
ALTER TABLE scan_history ADD COLUMN actor TEXT;
ALTER TABLE deploy_history ADD COLUMN actor TEXT;
