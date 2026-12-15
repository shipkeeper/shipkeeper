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
# Relie le paquet GHCR au dépôt public. Dans l'étape finale : un LABEL des étapes deps et build n'atteint pas l'image.
LABEL org.opencontainers.image.source="https://github.com/shipkeeper/shipkeeper"
WORKDIR /app

RUN apk add --no-cache su-exec shadow && \
    addgroup -g 1001 -S shipkeeper && \
    adduser -S -u 1001 -G shipkeeper shipkeeper

COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod +x /usr/local/bin/docker-entrypoint.sh

RUN mkdir -p /app/data && chown -R shipkeeper:shipkeeper /app/data

ENV NODE_ENV=production
ENV PORT=3000

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=10s --retries=3 \
  CMD wget -qO- http://localhost:3000/health || exit 1

ENTRYPOINT ["docker-entrypoint.sh"]
CMD ["node", "dist/backend/index.js"]
