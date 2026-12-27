# Deployment Architecture

Status: design. Targets: local development and a hackathon demo environment (testnet). Production design is Phase 2.

## Topology (MVP)

```mermaid
flowchart TB
  subgraph Host["docker compose (single host)"]
    PG[(postgres:17)]
    RD[(redis:7)]
    API[api]
    IDX[indexer]
    WK[worker]
    DB[dashboard<br/>optional]
  end
  API --> PG & RD
  IDX --> PG
  WK --> PG & RD
  IDX -->|HTTPS| RPC[Stellar testnet RPC]
  WK -->|HTTPS| WH[webhook receiver]
  DB --> API
```

`api`, `indexer`, `worker` are one image started with different commands. Image versions above are examples; pin exact tags when the compose file is written (issue F-06).

## Environment variables (names stable, values never committed)

Every process validates its environment at start with `apps/api/src/common/config.ts` and stops on the first invalid or missing variable. The error names the variables, never their values. An empty variable counts as unset.

| Variable | Required | Default | Rule |
|---|---|---|---|
| `NODE_ENV` | no | `development` | `development`, `test` or `production` |
| `PORT` | no | `3000` | HTTP port of the api process |
| `LOG_LEVEL` | no | `info` | pino level |
| `DATABASE_URL`, `REDIS_URL` | yes | | connections |
| `API_KEY_PEPPER` | yes | | key hashing secret, 32+ characters; the placeholder is refused in production |
| `APP_ENCRYPTION_KEY` | yes | | encrypts webhook secrets; 32 bytes in base64; the placeholder is refused in production |
| `STELLAR_NETWORK` | no | `testnet` | `testnet` or `mainnet` |
| `STELLAR_RPC_URLS` | on mainnet | public testnet RPC on testnet | comma-separated http(s) URLs, first is primary |
| `STELLAR_NETWORK_PASSPHRASE` | no | derived from the network | a value that does not match the network is refused |
| `INDEXER_START_LEDGER` | no | | positive integer |
| `INDEXER_POLL_INTERVAL_MS` | no | `2000` | at least 100 |
| `INDEXER_PAGE_LIMIT` | no | `1000` | 1 to 10,000, the RPC `getEvents` limit (VF-15). Keep the default: a page is one transaction with a 60-second timeout, and a page of 10,000 events is on its edge on the machine measured ([indexer-volume](../research/indexer-volume.md)) |
| `INDEXER_LAG_DEGRADED_LEDGERS` | no | `20` | lag above this many ledgers makes readiness show the indexer as `degraded` |
| `INDEXER_STALE_AFTER_SECONDS` | no | `120` | a cursor that has not moved for this long is `degraded`, whatever the last lag was |
| `METRICS_PORT` | no | unset (no listener) | port of the internal `/internal/metrics` listener, 1 to 65535, different from `PORT` |
| `METRICS_HOST` | no | `127.0.0.1` | interface of that listener; widen it only on a private network |
| `RECONCILIATION_TOLERANCE_LEDGERS` | no | `5` | 0 to 1000; a difference while the indexer is at most this many ledgers behind the chain is `in_flight`, not a mismatch |
| `MUXPAY_VAULT_WASM_HASHES` | no | empty | comma-separated 64-character lowercase hex hashes, allow-list for vault registration |
| `ALLOW_UNVERIFIED_VAULTS` | no | `false` | `true`/`false`; development only, refused in production |
| `WEBHOOK_ALLOW_PRIVATE_TARGETS` | no | `false` | `true`/`false`; development only, refused in production |
| `WEBHOOK_DELIVERY_CONCURRENCY` | no | `10` | 1 to 200, deliveries in flight at once in one worker process |
| `WEBHOOK_RECONCILE_INTERVAL_MS` | no | `5000` | 250 to 300,000, how often the worker reads Postgres for due deliveries |
| `RATE_LIMIT_KEY_PER_MINUTE` | no | `120` | requests per minute per API key |
| `RATE_LIMIT_IP_PER_MINUTE` | no | `600` | requests per minute per client IP |
| `RATE_LIMIT_STRICT_PER_MINUTE` | no | `10` | per key on key and endpoint management routes |

`.env.example` lists all of them with placeholders; a test checks that it is a valid development configuration and that production refuses its secrets. Compose passes them to the app containers. Demo account keys live in an untracked `.env.demo`.

## Environments

| Env | Purpose | Notes |
|---|---|---|
| local | development | compose; testnet RPC |
| ci | automated tests | Postgres and Redis service containers; no testnet by default; `@testnet` tests opt-in via workflow dispatch |
| demo | hackathon recording and judging | single VM or the developer machine; testnet |
| production | not planned for the MVP | Phase 2 |

## CI/CD (GitHub Actions)

| Workflow | Trigger | Steps |
|---|---|---|
| `ci.yml` | PR, push to `main` and `develop` | lint (F-04), typecheck, unit tests, integration tests with Postgres and Redis service containers, `npm audit` (reported, not a gate), docs/structure check, compose stack and image |
| `contracts.yml` (when contract exists) | PR touching `contracts/**` | `cargo fmt --check`, `cargo clippy`, `cargo test`, wasm build, Wasm hash artifact |
| `pr-title.yml` | PR opened, edited, reopened or updated | PR title is a Conventional Commit (`packages/config/pr-title.mjs`) |
| `testnet.yml` | manual dispatch | `npm run test:testnet`: tests tagged `testnet`. Stub until the CAP-84 flow test exists; its keys will come from GitHub secrets |
| `release.yml` | tag `v*` | build images, attach artifacts (post-hackathon) |

Required checks, their local equivalents and branch protection are in [github-setup](../planning/github-setup.md#ci-checks).

## Operational notes

- Migrations run as a one-shot job before `api` starts.
- `indexer` must run as a single instance per network (advisory lock enforces).
- Backups, monitoring and incident handling: see [`docs/operations/`](../operations/deployment.md).

## Deliberately absent

Kubernetes, service mesh, message brokers beyond Redis, multi-region, autoscaling, managed secrets. Added only when a concrete need appears.
