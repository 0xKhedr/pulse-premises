# syntax=docker/dockerfile:1.7
FROM node:24-bookworm-slim AS base
ENV NEXT_TELEMETRY_DISABLED=1 NODE_USE_SYSTEM_CA=1
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates openssl && rm -rf /var/lib/apt/lists/*
RUN --mount=type=secret,id=sbms_local_ca,target=/tmp/sbms-local-ca.cer,required=false \
    if [ -s /tmp/sbms-local-ca.cer ]; then \
      openssl x509 -inform DER -in /tmp/sbms-local-ca.cer -out /usr/local/share/ca-certificates/sbms-local-ca.crt && update-ca-certificates; \
    fi

FROM base AS dependencies
COPY web/package.json web/package-lock.json ./
RUN npm ci

FROM base AS builder
COPY --from=dependencies /app/node_modules ./node_modules
COPY web/ ./
RUN npm run build

FROM base AS runner
ENV NODE_ENV=production PORT=8000 HOSTNAME=0.0.0.0 DB_FILE=/app/data/smarthome.db UPLOAD_DIR=/app/uploads
COPY web/package.json web/package-lock.json ./
RUN npm ci --omit=dev && mkdir -p /app/data /app/uploads && chown node:node /app/data /app/uploads
COPY --from=builder --chown=node:node /app/.next ./.next
COPY --from=builder --chown=node:node /app/public ./public
COPY --from=builder --chown=node:node /app/server ./server
COPY --from=builder --chown=node:node /app/server.mjs /app/next.config.mjs ./
USER node
EXPOSE 8000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8000)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "server.mjs"]
