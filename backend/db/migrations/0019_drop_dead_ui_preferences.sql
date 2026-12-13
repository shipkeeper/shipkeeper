-- Préférences d'interface mortes, semées par 0001_initial_schema.sql et jamais réécrites :
-- - ui.language : la langue de l'UI est stockée par navigateur (localStorage,
--   frontend/src/i18n/index.ts) et les textes serveur (résumés LLM, notifications ntfy) suivent
--   DEFAULT_LANGUAGE. Elle valait toujours "fr" et forçait les résumés LLM en français.
-- - ui.theme : le thème est stocké par navigateur (localStorage, frontend/src/stores/theme.ts),
--   aucun code ne lit cette clé.
DELETE FROM preferences WHERE key IN ('ui.language', 'ui.theme');
