# Stage 1: Build standalone Node.js 24 ESM bundle
FROM node:24-alpine AS builder

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json tsconfig.node.json ./
COPY src ./src
RUN npm run build:node

# Stage 2: Minimal production runtime (built-in node:sqlite, zero node_modules)
FROM node:24-alpine AS runtime

WORKDIR /app
ENV NODE_ENV=production \
    NODE_USE_ENV_PROXY=1 \
    HOST=0.0.0.0 \
    PORT=8787 \
    DATA_DIR=/data \
    PUBLIC_DIR=/app/public \
    MIGRATIONS_DIR=/app/migrations

COPY --from=builder /app/dist/server.mjs ./dist/server.mjs
COPY public ./public
COPY migrations ./migrations

RUN mkdir -p /data && chown -R node:node /data /app
USER node

VOLUME ["/data"]
EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${PORT}/healthz" > /dev/null || exit 1

CMD ["node", "dist/server.mjs"]
