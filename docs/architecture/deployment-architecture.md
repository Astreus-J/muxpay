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

## Environment variables (planned, names stable, values never committed)

| Variable | Purpose |
|---|---|
| `NODE_ENV` | environment |
| `DATABASE_URL`, `REDIS_URL` | connections |
| `STELLAR_NETWORK` | `testnet` / `mainnet` |
| `STELLAR_RPC_URLS` | comma-separated, first is primary |
| `STELLAR_NETWORK_PASSPHRASE` | derived default per network |
| `INDEXER_START_LEDGER`, `INDEXER_POLL_INTERVAL_MS`, `INDEXER_PAGE_LIMIT` | indexer |
| `MUXPAY_VAULT_WASM_HASHES` | allow-list for vault registration |
| `ALLOW_UNVERIFIED_VAULTS` | dev only |
| `API_KEY_PEPPER` | key hashing secret |
| `APP_ENCRYPTION_KEY` | encrypts webhook secrets |
| `WEBHOOK_ALLOW_PRIVATE_TARGETS` | dev only, default `false` |
| `LOG_LEVEL` | logging |

`.env.example` documents all of them with placeholders. Demo account keys live in an untracked `.env.demo`.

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
