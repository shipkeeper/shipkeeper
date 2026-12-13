// Format du jeton d'installation : 32 octets aléatoires en hexadécimal (backend/services/setupToken.ts, randomBytes(32)).
// Seule définition, lue par le serveur (validateSetupToken) et par le formulaire d'installation (frontend/src/pages/Setup.tsx) :
// le formulaire ne refuse jamais un jeton que le serveur accepterait, ni l'inverse.
// Sans drapeau g ni y : test() ne garde aucun état (lastIndex) d'un appel à l'autre.
export const SETUP_TOKEN_PATTERN = /^[0-9a-f]{64}$/i
