# Node 24 LTS, version corrigée du 2026-10-21 (CVE-2026-111497 Brotli RCE, contournements de
# vérification TLS - https://nodejs.org/en/blog/vulnerability/october-2026-security-releases).
# Node 20 est en fin de vie et ne reçoit plus de correctifs. Version épinglée : à remonter à
# chaque publication de sécurité Node.js.
FROM node:24.22.1-alpine AS deps
WORKDIR /app
RUN apk add --no-cache python3 make g++
ENV npm_config_fetch_retries=5 \
    npm_config_fetch_retry_mintimeout=20000 \
    npm_config_fetch_retry_maxtimeout=120000
COPY package*.json ./
RUN npm ci --omit=dev

FROM node:24.22.1-alpine AS build
WORKDIR /app
RUN apk add --no-cache python3 make g++
ENV npm_config_fetch_retries=5 \
    npm_config_fetch_retry_mintimeout=20000 \
    npm_config_fetch_retry_maxtimeout=120000
COPY package*.json ./
RUN npm ci
COPY . .
RUN npm run build

FROM node:24.22.1-alpine AS runtime
# Version affichée aux utilisateurs connectés (GET /api/about) : passée par release.yml depuis le tag, jamais saisie à la
# main. dev par défaut ; pour une build locale, --build-arg SHIPKEEPER_VERSION=$(git rev-parse --short HEAD) (.git est
# exclu du contexte par .dockerignore, le SHA ne peut pas être calculé ici).
ARG SHIPKEEPER_VERSION=dev
# Relie le paquet GHCR au dépôt public. Dans l'étape finale : un LABEL des étapes deps et build n'atteint pas l'image.
LABEL org.opencontainers.image.source="https://github.com/shipkeeper/shipkeeper" \
      org.opencontainers.image.version="${SHIPKEEPER_VERSION}"
WORKDIR /app

# Bits setuid et setgid retirés juste après l'installation des paquets : shadow apporte passwd, chage, gpasswd, chsh et
# chfn (setuid root), linux-pam (dépendance de shadow) unix_chkpwd (setgid shadow). ShipKeeper n'en utilise aucun :
# l'entrypoint tourne déjà en root (groupmod, usermod, chown), puis su-exec abaisse les droits par appels système, sans
# binaire setuid. Avec security_opt no-new-privileges (docker-compose.yml), ces bits seraient de toute façon ignorés.
RUN apk add --no-cache su-exec shadow && \
    find / -xdev -perm /6000 -type f -exec chmod ug-s {} + && \
    addgroup -g 1001 -S shipkeeper && \
    adduser -S -u 1001 -G shipkeeper shipkeeper

COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod +x /usr/local/bin/docker-entrypoint.sh

RUN mkdir -p /app/data && chown -R shipkeeper:shipkeeper /app/data

# Contrôle bloquant, après la dernière couche qui ajoute des fichiers : la build échoue si un fichier setuid ou setgid
# subsiste (paquet ajouté plus tard, COPY d'un fichier marqué). Doublé côté CI sur l'image construite (ci.yml).
RUN if find / -xdev -perm /6000 -type f | grep -q .; then \
      echo "setuid/setgid files left in the image:" >&2; find / -xdev -perm /6000 -type f >&2; exit 1; \
    fi

ENV NODE_ENV=production
ENV PORT=3000
ENV SHIPKEEPER_VERSION=${SHIPKEEPER_VERSION}

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=10s --retries=3 \
  CMD wget -qO- http://localhost:3000/health || exit 1

ENTRYPOINT ["docker-entrypoint.sh"]
CMD ["node", "dist/backend/index.js"]
