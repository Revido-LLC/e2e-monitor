FROM node:26-bookworm-slim AS build

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:26-bookworm-slim

ARG APP_VERSION=0.1.0
ARG E2E_VERSION=unknown

LABEL org.opencontainers.image.source="https://github.com/Revido-LLC/e2e-monitor" \
      org.opencontainers.image.version="${APP_VERSION}" \
      org.opencontainers.image.title="e2e Monitor" \
      org.opencontainers.image.description="Self-hosted synthetic E2E browser monitoring powered by e2e" \
      io.e2e-monitor.e2e-version="${E2E_VERSION}"

ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    DATA_DIR=/data \
    NODE_ENV=production

WORKDIR /app

COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist

RUN mkdir -p /data \
    && npx e2e-web install chromium --with-deps \
    && rm -rf /var/lib/apt/lists/*

EXPOSE 3000

CMD ["node", "dist/index.js"]
