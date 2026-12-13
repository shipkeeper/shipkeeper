-- Finding #2 (audit sécurité 2026-07-27) : révocation de session au changement de
-- mot de passe/rôle. Nom générique délibéré (pas "password_or_role_change_at") pour ne pas
-- fermer la porte à une future extension non spécifiée aujourd'hui.
ALTER TABLE users ADD COLUMN credentials_changed_at INTEGER;
