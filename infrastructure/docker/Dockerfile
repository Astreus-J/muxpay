# syntax=docker/dockerfile:1
#
# One image, three commands (api, indexer, worker): see docs/architecture/deployment-architecture.md.
# Build from the repository root:  docker build -f infrastructure/docker/Dockerfile -t muxpay-api .
#
# Targets:
#   runtime  (default) production dependencies and compiled code only, runs as the unprivileged `node` user
#   migrate  same code plus the Prisma CLI, runs `prisma migrate deploy` and exits

ARG NODE_IMAGE=node:24.23.0-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f

FROM ${NODE_IMAGE} AS base
WORKDIR /app
ENV NPM_CONFIG_UPDATE_NOTIFIER=false \
    NPM_CONFIG_FUND=false \
    NPM_CONFIG_AUDIT=false

# Only the manifests, so the install layer is reused until a dependency changes.
FROM base AS manifests
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/
COPY apps/dashboard/package.json apps/dashboard/
COPY packages/config/package.json packages/config/
COPY packages/sdk/package.json packages/sdk/
COPY packages/shared/package.json packages/shared/
COPY packages/stellar/package.json packages/stellar/

FROM manifests AS dev-deps
RUN npm ci

FROM manifests AS prod-deps
# --omit=optional matters: the lockfile marks the whole Prisma CLI tree (and typescript, react, ...) as
# devOptional because @prisma/client lists `prisma` as an optional peer, and --omit=dev alone keeps it.
# Dropping it takes node_modules from 393 MB to 148 MB. Nothing the app imports is optional.
RUN npm ci --omit=dev --omit=optional --workspace @muxpay/api

FROM dev-deps AS build
COPY apps/api apps/api
COPY packages packages
# Compiles the workspace libraries (packages/*/dist), then generates the Prisma client and compiles apps/api/dist.
RUN npm run build:packages && npm run build -w @muxpay/api

FROM build AS migrate
# The Prisma schema engine looks for OpenSSL; the slim image does not ship it.
RUN apt-get update \
 && apt-get install -y --no-install-recommends openssl \
 && rm -rf /var/lib/apt/lists/*
# npm does not run the engines postinstall by default; do it at build time, so the schema engine
# for this OpenSSL is in the image and `migrate deploy` never downloads anything when it runs.
RUN npm rebuild @prisma/engines
USER node
WORKDIR /app/apps/api
CMD ["npx", "prisma", "migrate", "deploy"]

FROM base AS runtime
ENV NODE_ENV=production
COPY --from=prod-deps /app/package.json /app/package-lock.json ./
COPY --from=prod-deps /app/node_modules node_modules
COPY --from=prod-deps /app/packages packages
COPY --from=prod-deps /app/apps/api/package.json apps/api/package.json
# Packages npm could not hoist (version conflicts) live next to the workspace.
COPY --from=prod-deps /app/apps/api/node_modules apps/api/node_modules
# The libraries resolve to their compiled output (`exports` in their package.json).
COPY --from=build /app/packages/shared/dist packages/shared/dist
COPY --from=build /app/packages/stellar/dist packages/stellar/dist
COPY --from=build /app/apps/api/dist apps/api/dist
USER node
WORKDIR /app/apps/api
EXPOSE 3000
CMD ["node", "dist/main.js"]
