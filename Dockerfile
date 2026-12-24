FROM node:22-alpine AS builder
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
RUN npm run build

# Litestream (backup contínuo do SQLite). Binário estático oficial, conferido
# pelo SHA-256 publicado no release.
FROM alpine:3.20 AS litestream
ARG TARGETARCH
ARG LITESTREAM_VERSION=0.5.19
RUN set -e; \
  case "$TARGETARCH" in \
    arm64) ARCH=arm64; SUM=031b0929c903a52b3a90177f16c168b837bd01978027237806fdca88bbd970f9 ;; \
    *) ARCH=x86_64; SUM=35d6df14ea5462e442a56f819318a6fd305ae7d9f8a5d9b71b27662124c2ec87 ;; \
  esac; \
  FILE="litestream-${LITESTREAM_VERSION}-linux-${ARCH}.tar.gz"; \
  wget -q "https://github.com/benbjohnson/litestream/releases/download/v${LITESTREAM_VERSION}/${FILE}"; \
  echo "${SUM}  ${FILE}" | sha256sum -c -; \
  tar -xzf "$FILE" litestream; \
  install -m 0755 litestream /usr/local/bin/litestream

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=4320
# Dentro do container precisa escutar em todas as interfaces, senao o -p 4320:4320 nao alcanca.
ENV HOST=0.0.0.0
# bsdtar: abre o pacote 7z do DATASUS (o tar do Alpine não lê 7z).
RUN apk add --no-cache libarchive-tools
COPY --from=builder /app/package*.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=builder /app/server ./server
COPY --from=builder /app/scripts ./scripts
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/public ./public
COPY --from=litestream /usr/local/bin/litestream /usr/local/bin/litestream
COPY deploy/litestream.yml /etc/litestream.yml
# Roda sem root: se alguem achar uma falha no Node, nao vira dono do servidor.
RUN mkdir -p /app/data && chown -R node:node /app/data
USER node
EXPOSE 4320
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -qO- http://127.0.0.1:4320/api/health >/dev/null || exit 1
CMD ["sh", "scripts/docker-entrypoint.sh"]
