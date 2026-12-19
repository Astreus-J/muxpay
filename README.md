# MuxPay

**Developer-first payment identification, indexing, and reconciliation infrastructure for Stellar.**

> **Status: planning phase. Pre-alpha, nothing functional is built yet.** This repository currently contains research, product definition, architecture, security design and an execution plan. Feature status is tracked honestly in the [table below](#development-status).

## Problem

A business that receives stablecoin payments on Stellar usually holds funds in one address. It still needs to know **which customer paid**, how much, whether the payment is final, whether it was already processed, and to tell its own systems about it, even if its own service was down for hours. Memos solve tagging for classic accounts, but a transaction that invokes a contract carries no memo, and every team ends up rebuilding the same indexer, ledger and webhook plumbing.

## Solution

Stellar Protocol 30 added **muxed contract addresses** ([CAP-84](https://github.com/stellar/stellar-protocol/blob/master/core/cap-0084.md)): a contract address plus a 64-bit id (`W…`). A payer sends a normal Stellar Asset Contract `transfer` to that address; the id shows up in the event as `to_muxed_id`.

CAP-84 is only an addressing primitive. It gives no customer accounts, no per-customer balances, no reconciliation and no notifications. **MuxPay builds those**:

1. A tenant registers a vault contract it owns and creates customers.
2. MuxPay allocates one `W…` destination per customer on the shared vault.
3. A payer transfers an asset to that `W…`.
4. The indexer reads the event from Stellar RPC, identifies the customer, records the payment in an append-only subledger, and sends a signed webhook.
5. The tenant queries payment history through a REST API and a TypeScript SDK.

MuxPay is **non-custodial**: it holds no keys that can move tenant funds. Chain is the source of truth for money; MuxPay is the source of truth for attribution.

We do not claim to be the first project to use CAP-84 deposit addresses; see [competitive positioning](docs/product/competitive-positioning.md).

## Key capabilities and development status

| Capability | Status |
|---|---|
| Research and CAP-84 technical validation | Documented; experiments **not yet run** ([technical-validation](docs/research/technical-validation.md)) |
| Vault contract (Soroban) | Planned |
| `W…` destination generation | Planned |
| Event indexer (resumable, replay-safe) | In progress: poll loop (I-01) and transactional storage with single-writer lock (I-02) done; matching and replay command planned |
| Payment identification and subledger | Planned |
| REST API `/v1` + OpenAPI | Planned |
| TypeScript SDK | Planned |
| Signed webhooks with retries | Planned |
| Reconciliation against vault balance | Planned (P1) |
| Read-only dashboard | Planned (P1, go/no-go on 2026-12-24) |
| Mainnet use, security audit | Not planned for the hackathon |

## Architecture overview

A modular monolith in a TypeScript monorepo (one NestJS codebase run as API, indexer and webhook worker), PostgreSQL as the system of record, Redis for queue scheduling and rate limits, and one minimal Soroban vault. No microservices.

```mermaid
flowchart LR
  Payer -->|SAC transfer to W…| SAC[Stellar Asset Contract]
  SAC --> Vault[MuxPayVault]
  Indexer -->|getEvents| RPC[Stellar RPC]
  Indexer --> PG[(PostgreSQL)]
  API --> PG
  Worker --> PG
  Worker -->|signed webhook| Tenant
  Tenant -->|REST / SDK| API
```

Details: [architecture overview](docs/architecture/overview.md), [ADRs](docs/architecture/decisions/README.md).

## Technology stack (proposed; versions verified 2026-12-17)

| Layer | Choice |
|---|---|
| Language | TypeScript (strict), Node.js 24; Rust for the contract |
| API | NestJS, REST, OpenAPI, Zod validation |
| Chain | `@stellar/stellar-sdk` ≥ 17.3.0, Stellar RPC, Soroban SDK 30 |
| Data | PostgreSQL, Prisma (raw SQL for constraints) |
| Async | Postgres outbox + BullMQ on Redis |
| SDK | TypeScript, zero runtime dependencies |
| Dashboard | React, TypeScript, Tailwind (optional) |
| Infra | Docker, Docker Compose, GitHub Actions |

Compatibility of the full stack is an open spike ([R-05](docs/planning/issue-index.md)).

## Getting started

The backend skeleton runs (health, errors, logging, database schema); there are no product endpoints yet. Needs Docker with Compose, Node 24 (`.nvmrc`) and Python 3.

```bash
git clone <repository-url> && cd muxpay
cp .env.example .env                                  # placeholders; edit POSTGRES_PASSWORD (URL-safe) and the matching DATABASE_URL
docker compose up -d postgres redis                   # Postgres 17 and Redis 7, both reach "healthy"
npm ci && npm test                                    # database tests run when DATABASE_URL points at that Postgres
npm run lint && npm run format:check                  # ESLint (type-aware) and Prettier checks
docker compose --profile app up -d --build            # optional: migrate + api, indexer, worker from one image
curl localhost:3000/health/ready                      # {"status":"ok","checks":{"postgres":"ok","redis":"ok"}}

python3 scripts/check_docs.py                         # docs, links, issue ids, secret patterns
python3 scripts/planning/github_planning.py stats     # plan size, critical path
```

Details, ports and what the image contains: [infrastructure/docker/README.md](infrastructure/docker/README.md).

Start reading at [docs/README.md](docs/README.md). The hackathon scenario is in the [demo plan](docs/demo/demo-plan.md).

## Repository structure

```
apps/api            NestJS app: HTTP API, indexer, worker      (planned)
apps/dashboard      Read-only dashboard                        (planned, optional)
packages/stellar    Stellar integration library                (planned)
packages/shared     Zod schemas, types, error codes            (planned)
packages/sdk        TypeScript SDK                             (planned)
packages/config     TS / lint presets                          (planned)
contracts/vault     Soroban vault (Rust)                       (planned)
infrastructure/     Dockerfile, scripts                        (docker-compose.yml at the root)
tests/              integration, e2e, fixtures                 (planned)
docs/               research, product, architecture, security, operations, demo, planning
planning/           machine-readable issue, label and milestone manifests
scripts/            planning tool, docs check
.github/            templates, CI
```

## Roadmap

Hackathon MVP (2026-12-18 → 2026-12-29) → hardening → product breadth → ecosystem. See [roadmap](docs/product/roadmap.md), [MVP scope](docs/product/mvp-scope.md) and the [execution plan](docs/planning/execution-plan.md), which states plainly that the full P0 list exceeds one or two builders' capacity and defines a cut ladder.

## Project board

Execution is tracked on the public [MuxPay board](https://github.com/users/wallace-mht/projects/1): Backlog → Ready → In progress → In review → Done, with Priority, Milestone and Estimate fields, and views by priority and by milestone. The board is generated and verified from the manifests by `python3 scripts/planning/github_planning.py board --repo Astreus-J/muxpay --owner wallace-mht`; see [GitHub setup](docs/planning/github-setup.md#project-board).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). English only, conventional commits, no secrets, honest status. Security reports: [SECURITY.md](SECURITY.md).

## License

Apache License 2.0. See [LICENSE](LICENSE).
