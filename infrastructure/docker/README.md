# infrastructure/docker

Compose stack and the application image (issue F-06). The compose file is `docker-compose.yml` at the repository root so `docker compose up` works from a fresh clone.

## Services

| Service | Image | Notes |
|---|---|---|
| `postgres` | `postgres:17.12-alpine3.25`, pinned by digest | Named volume `pgdata`; healthcheck `pg_isready`; published on `127.0.0.1:${POSTGRES_PORT}` only |
| `redis` | `redis:7.4.12-alpine3.22`, pinned by digest | AOF on, `maxmemory-policy noeviction` (BullMQ must never lose jobs to eviction); volume `redisdata`; loopback only; no password because it is not reachable from the network |
| `migrate` | `muxpay-migrate:local` (profile `app`) | Runs `prisma migrate deploy` and exits; the app services wait for it |
| `api`, `indexer`, `worker` | `muxpay-api:local` (profile `app`) | One image, three commands (`node dist/main.js`, `dist/indexer.js`, `dist/worker.js`); `api` has a healthcheck on `/health/ready` |

`docker compose up -d postgres redis` starts only the two dependencies. `docker compose --profile app up -d --build` adds the application.

## Configuration

`API_KEY_PEPPER` is also required (compose refuses to start without it); the `.env.example` value is a placeholder that the API refuses in production.

Everything comes from `.env` (copy of `.env.example`, git-ignored). `POSTGRES_PASSWORD` is required: compose refuses to start without it, and nothing in the repository has a real credential. The `.env.example` value is a placeholder; change it, and keep it URL-safe (letters, digits, `-`, `_`, `.`) because compose builds `DATABASE_URL` from it. Inside compose the app reaches `postgres` and `redis` by service name; `DATABASE_URL` and `REDIS_URL` in `.env` are for processes you start on the host.

Changing `POSTGRES_PASSWORD` after the first start does **not** change the password inside an existing `pgdata` volume; recreate it (`docker compose down -v`, which deletes the data) or change it with `ALTER USER`.

## The image (`Dockerfile`)

Build from the repository root: `docker build -f infrastructure/docker/Dockerfile -t muxpay-api .`

- Base `node:24.23.0-bookworm-slim`, pinned by digest, the same Node major that CI and `.nvmrc` use.
- Stages: manifests, dev-deps, prod-deps, build, then two targets. `runtime` (default) has production dependencies and `dist` only, runs as the unprivileged `node` user and cannot write to `/app`. `migrate` adds the Prisma CLI and OpenSSL and runs `prisma migrate deploy`.
- `runtime` installs with `npm ci --omit=dev --omit=optional`. `--omit=dev` alone leaves the entire Prisma CLI tree, typescript and react in the image, because the lockfile marks them `devOptional` (VF-42).
- The Prisma schema engine is fetched at build time (`npm rebuild @prisma/engines`), so `migrate deploy` downloads nothing when it runs. npm does not run that postinstall on its own.
- No secrets are copied: `.dockerignore` excludes `.env*` (except `.env.example`), `.git`, docs and tests.

## Not covered

TLS, secrets management and image scanning (production is Phase 2); multi-arch builds (amd64 tested only); image publishing.
