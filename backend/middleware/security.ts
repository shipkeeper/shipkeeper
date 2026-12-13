import helmet from 'helmet'
import { env } from '../config/env'

// upgrade-insecure-requests et HSTS supposent que le navigateur peut atteindre le serveur
// en HTTPS. Sur un déploiement homelab HTTP direct (EXTERNAL_TLS_ENABLED=false, cas standard
// documenté, aucun reverse proxy TLS en façade), ces directives par défaut de Helmet
// casseraient le chargement des assets (upgrade-insecure-requests force des requêtes https://
// qui échouent faute de listener TLS) ou risqueraient de verrouiller le navigateur sur HTTPS
// via un HSTS mis en cache (Strict-Transport-Security), y compris si la topologie change
// ensuite vers du HTTP direct - donc désactivées dans ce cas. Sur un déploiement HTTPS
// (EXTERNAL_TLS_ENABLED=true, ex. derrière Caddy comme Portainer sur host-a), le navigateur
// atteint bien le serveur en TLS : les deux protections sont réactivées.
export const securityHeaders = helmet({
  contentSecurityPolicy: {
    directives: {
      ...helmet.contentSecurityPolicy.getDefaultDirectives(),
      ...(env.EXTERNAL_TLS_ENABLED ? {} : { 'upgrade-insecure-requests': null }),
    },
  },
  hsts: env.EXTERNAL_TLS_ENABLED,
})
