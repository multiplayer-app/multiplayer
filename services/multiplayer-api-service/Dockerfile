ARG NODE_VERSION=26.12.1

FROM node:${NODE_VERSION}-bookworm-slim AS base
ENV PNPM_HOME="/pnpm"
RUN npm i -g corepack@0.36.0 && corepack enable
RUN npm i -g turbo



FROM base AS prepare
ARG SERVICE_FOLDER
WORKDIR /app
COPY . .
RUN PACKAGE_NAME=$(node -p "require('./${SERVICE_FOLDER}/package.json').name") \
  && turbo prune $PACKAGE_NAME --docker



FROM base AS builder
ARG SERVICE_FOLDER
WORKDIR /app
COPY --from=prepare /app/out/json/ .
RUN  --mount=type=cache,id=pnpm,target=${PNPM_HOME} \
  pnpm config set store-dir ${PNPM_HOME} && \
  pnpm install --frozen-lockfile --prefer-offline
COPY --from=prepare /app/out/full/ .
RUN --mount=type=cache,id=turbo,target=/app/.turbo turbo build



# MongoDB migrations (not a pnpm workspace package, so turbo prune does not include them)
FROM node:${NODE_VERSION}-bookworm-slim AS migrations
WORKDIR /app/migrations
COPY migrations/package.json migrations/package-lock.json ./
RUN --mount=type=cache,id=npm,target=/root/.npm \
  npm ci --omit=dev --no-audit --no-fund
COPY migrations/ ./



FROM node:${NODE_VERSION}-bookworm-slim AS runner
ARG SERVICE_VERSION
ENV SERVICE_VERSION=$SERVICE_VERSION
ARG SERVICE_FOLDER
ENV SERVICE_FOLDER=$SERVICE_FOLDER
WORKDIR /app/${SERVICE_FOLDER}

RUN apt-get update && \
    apt-get install -y chromium \
                       fonts-liberation \
                       libatk-bridge2.0-0 \
                       libatk1.0-0 \
                       libatspi2.0-0 \
                       libdrm2 \
                       libgbm1 \
                       libgtk-3-0 \
                       libnspr4 \
                       libnss3 \
                       libx11-xcb1 \
                       libxcomposite1 \
                       libxdamage1 \
                       libxfixes3 \
                       libxrandr2 \
                       xdg-utils && \
    rm -rf /var/lib/apt/lists/*
ENV PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium

# USER node
COPY --from=builder /app /app
COPY --from=migrations /app/migrations /app/migrations
COPY --chmod=755 ${SERVICE_FOLDER}/docker-entrypoint.sh /usr/local/bin/api-entrypoint.sh

EXPOSE 3000
# Runs pending migrations (MIGRATE_ON_START=false to skip), then execs CMD.
ENTRYPOINT ["api-entrypoint.sh"]
CMD ["node", "./dist/index.js"]
