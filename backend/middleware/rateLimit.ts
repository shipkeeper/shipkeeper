import rateLimit from 'express-rate-limit'

// Réglage « trust proxy » d'Express (V1, T7) : X-Forwarded-For n'est lu que si le pair TCP est une adresse
// de bouclage, link-local ou privée (10/8, 172.16/12, 192.168/16, fc00::/7), puis de droite à gauche tant que
// l'entrée est privée. Derrière un reverse proxy du réseau local ou Docker, chaque client a ainsi son propre
// compteur (req.ip, clé des limiteurs ci-dessous) ; un pair public ne peut rien y injecter. Jamais true, et pas de
// variable TRUST_PROXY (après la V1).
// Limite assumée : un pair du réseau local peut forger X-Forwarded-For et changer de compteur à volonté. Le
// ralentissement par compte (connexion, routes/auth.ts) ne dépend pas de l'IP et reste actif.
// L'authentification par proxy ne lit jamais req.ip : seulement req.socket.remoteAddress (middleware/auth.ts).
export const TRUST_PROXY: readonly string[] = ['loopback', 'linklocal', 'uniquelocal']

// Une seule instance, montée sur plusieurs routes (/api/auth/login, /api/auth/setup,
// /api/auth/password - voir backend/index.ts) : le budget de 10 requêtes/15min est donc
// partagé/cumulé entre ces routes pour une même IP, pas 10 par route individuellement.
// Intentionnel, pas un effet de bord de la réutilisation de l'instance : un attaquant qui
// grille son quota sur /login se retrouve aussi limité sur /password avec la même IP, ce qui
// est plus strict, jamais plus permissif. Si une route a un jour besoin d'un budget isolé,
// créer une instance rateLimit() dédiée plutôt que de réutiliser authLimiter.
export const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
})

export const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 500,
  standardHeaders: true,
  legacyHeaders: false,
})
