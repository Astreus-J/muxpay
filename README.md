<p align="center">
  <img src="apps/landing/assets/logo-256.png" alt="The MuxPay logo: a lattice of glass cubes joined by bars" width="128" height="128" />
</p>

# MuxPay

**Developer-first payment identification, indexing, and reconciliation infrastructure for Stellar.**

> **Status: v0.1.3, a hackathon MVP for Stellar Hacks: Full Orbit (checked against `release/0.1.3` on 2026-12-27).** The vault contract, the API, the indexer, the subledger, signed webhooks, the TypeScript SDK, the dashboard and the three-customer demo scenario are built and have run on Stellar **testnet**. Nothing here is audited or meant for mainnet, the version is tagged `v0.1.0` on GitHub, and nothing is published to npm or any other registry. Each row of the [status table](#key-capabilities-and-development-status) says what it was checked against, and the [limits](#known-limits) are listed at the end of it.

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

Checked on 2026-12-25 against `develop` (release v0.1.0): unit and integration tests pass in CI, and the vault, indexer and API ran end to end on Stellar testnet (the demo scenario, DM-01 and DM-03, and the opt-in CAP-84 flow test, QA-03). "Done" means built and tested at that level, not production-ready.

| Capability | Status | Where it is, and how it was checked |
|---|---|---|
| Research and CAP-84 technical validation | Done, with items deferred | Experiments E-01, E-03 and E-05 run on testnet; E-02 done (R-02), E-04 done for the SDK versions and the CLI, Freighter read in source only (R-04: no wallet run), E-06 captured on testnet (P-08), building it post-MVP; A-05 (official rules page) still open. [technical-validation](docs/research/technical-validation.md), section 10 |
| Vault contract (Soroban, soroban-sdk 30) | Done, testnet only | `contracts/vault`: roles, withdraw, sweep, role rotation; 28 tests pass (1 ignored), among them invariants over random sequences of calls (C-08), resource budget checked on the built Wasm, a rule-by-rule mutation check (17 mutants); deployed to testnet by `scripts/deploy-vault.mjs` with its Wasm hash verified. A non-SAC deposit entry point (C-07) is not built |
| `W…` destination generation | Done | `POST /v1/destinations` derives the address with `@muxpay/stellar` (encode, decode, validation) |
| Event indexer (resumable, replay-safe) | Done | Poll loop with cursor paging, raw events and the cursor stored in one transaction under a single-writer lock, retention-gap stop, RPC failover and backoff, lag metrics, vault outflows. Crash recovery and replay are tested (I-05) and shown on testnet (DM-03). There is no separate replay command: the demo rewinds the cursor. Backfill beyond RPC retention (I-10) is not built |
| Payment identification and subledger | Done | Matcher creates payments by (vault, mux id); unattributed transfers are kept and reported; append-only balanced journals; reversals and adjustments; reconciliation of the vault balance against the subledger (`POST /v1/reconciliations`). Manual assignment of an unattributed payment (`POST /v1/payments/{id}/assignment`, P-07) is built; payment requests with an expected amount (P-06) are specified, not built |
| REST API `/v1` + OpenAPI | Done | 34 operations (32 under `/v1`, plus the two health checks) in [docs/api/openapi.json](docs/api/openapi.json): customers, assets, vaults, destinations, payments, balances, reconciliations, corrections (reversal, assignment, adjustments), webhook endpoints and deliveries, and API keys (the current one, list, create, revoke). API keys with scopes, idempotency keys, rate limits, an audit log and row-level security |
| TypeScript SDK | Done for the MVP | `@muxpay/sdk`: client with retries and idempotency, typed errors, resources for customers, vaults, assets, destinations, payments (async-iterator pagination, K-04) and webhook endpoints, `buildSacTransfer` to pay a `W…`, and `verifyWebhook` (`@muxpay/sdk/webhooks`). Contract tests against the real API (K-05) and the [SDK documentation](docs/sdk/README.md) with its [quickstart](docs/sdk/quickstart.md) (K-06) are in; no methods yet for reversal, assignment, adjustments or reconciliations. Not published to npm |
| Signed webhooks with retries | Done | Events written in the payment's own transaction, HMAC signatures with shared test vectors, BullMQ delivery with a retry schedule and an SSRF guard, delivery log, manual redelivery, secret rotation with a dual-signing window. The demo has a local receiver that verifies signatures |
| Dashboard | Done for the MVP scope | Vite + React 19 + Tailwind 4, drawn as a ledger in the colours of the pitch deck (a deep blue-black ground, gold and cyan accents, ruled lines, serif headings, tabular figures; one dark theme, system fonts only). Sign-in with a pasted key (D-02), overview and live payment feed (D-03), customers with balances and history (D-04), payment detail with the chain evidence, the explorer link and the ledger postings (D-05). Settings (D-06) manage webhook endpoints and API keys, with secrets shown once, when the pasted key has the read, write and admin scopes (otherwise the dashboard only reads); the terminal feed (`node scripts/demo/feed.ts`, DM-05) shows the same payments as they arrive. Seen in a real browser against a live testnet run ([evidence](docs/demo/evidence/README.md)); the look was redrawn after that capture, with the same data and behaviour. No dark theme |
| Demo scenario on testnet | Done, evidence captured | `node scripts/demo/setup.ts`, `run.ts` and `resilience.ts`: three customers paid 25, 40 and 7.5 MUXUSD, unattributed transfers, indexer restart, replay, a second tenant that cannot see the first. Recordings, screenshots, explorer links, webhook and test output are in [`docs/demo/evidence/`](docs/demo/evidence/README.md) (DM-04). One command, `npm run demo:e2e -- --rounds 2`, runs the whole scenario twice on empty databases ([runbook](docs/operations/deployment.md#the-whole-scenario-in-one-command-qa-04), QA-04) |
| Opt-in testnet test of the CAP-84 flow | Done | `npm run test:testnet` (needs Postgres and a funded payer); skipped everywhere else. The manual GitHub workflow needs the `testnet` environment to be created by the repository owner |
| Mainnet use, security audit | Not planned for the hackathon | Our own security review (QA-09, [review](docs/security/review-qa-09.md)) and threat model review (QA-05) are done; no external audit |

## See it work

The fastest way to judge the project is the recorded run of the demo scenario: three customers paid on testnet, two transfers nobody could attribute, an indexer that was stopped and restarted without losing a payment, signed webhooks (one deliberately tampered with and refused), and the dashboard reading all of it. Everything is in [`docs/demo/evidence/`](docs/demo/evidence/README.md): terminal recordings, API answers, screenshots, webhook logs and test output, each with the transaction hashes to check on an explorer. The same evidence says what it does not show, including that the vault's on-chain balance (111.9 MUXUSD) is higher than the books of the database captured for the run (86.5 MUXUSD), because earlier runs paid the same vault before that database existed.

### The dashboard

The dashboard in its current look, reading a run of the scenario on testnet (2026-12-26, seven transfers; the [transactions and the command output](docs/demo/dashboard-live/README.md) are next to the images). The captures of the earlier run, in the [evidence package](docs/demo/evidence/README.md), predate the redesign.

![The overview: four figures and the live list of payments](docs/demo/dashboard-live/02-overview.png)

![A payment nobody could attribute: its chain evidence and the ledger postings that balance to zero](docs/demo/dashboard-live/05-payment-detail-unattributed.png)

![Settings with a key that can write: webhook endpoints and API keys](docs/demo/dashboard-live/08-settings.png)

## Known limits

Not built, or built only in part, as of v0.1.3. The [changelog](CHANGELOG.md) has the long list.

- **Testnet only.** No mainnet deployment, no external audit, no production hosting.
- **Single-asset demo.** The scenario pays one test asset (`MUXUSD`, with a Stellar Asset Contract). Classic deposits that reach a SAC event are captured as experiment E-06; a non-SAC deposit entry point (C-07) is not built.
- **Indexer history.** It reads what the RPC still retains; backfill beyond that window (I-10) is not built.
- **SDK.** Published to npm as `@muxpay/sdk`, for testnet. No methods yet for reversal, assignment, adjustments or reconciliations.
- **Dashboard.** Reads, plus Settings with an admin key; no payment requests with expected amounts (P-06 is specified, not built), no corrections from the UI, dark theme only.
- **Wallets.** The pay flow was run with the `stellar` CLI and `@stellar/stellar-sdk`; Freighter was read in source but not run (R-04).
- **Not yet done by the owner:** the `testnet` GitHub environment for the manual testnet workflow, the tag, the submission video and text.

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

## Technology stack (versions from the lockfile on 2026-12-24)

| Layer | Choice |
|---|---|
| Language | TypeScript (strict), Node.js 24; Rust for the contract |
| API | NestJS 12, REST, OpenAPI, Zod 4 validation |
| Chain | `@stellar/stellar-sdk` 17.5, Stellar RPC, Soroban SDK 30 |
| Data | PostgreSQL 17, Prisma 7 (raw SQL for constraints and row-level security) |
| Async | Postgres outbox + BullMQ 6 on Redis 7 |
| SDK | TypeScript, no runtime dependencies (ADR-0009) |
| Dashboard | React 19, Vite 8, Tailwind 4 (reads; Settings can manage webhooks and keys with an admin key) |
| Infra | Docker, Docker Compose, GitHub Actions |

The stack's compatibility was settled by spike R-05 (see [technical-validation](docs/research/technical-validation.md)); the details are in the lockfile.

## Getting started

The API, the indexer and the webhook worker run from one codebase. Needs Docker with Compose, Node 24 (`.nvmrc`) and Python 3. To run the whole demo on Stellar testnet (deploy a vault, create the demo asset and accounts, pay three customers), follow the [deployment runbook](docs/operations/deployment.md).

```bash
git clone https://github.com/Astreus-J/muxpay.git && cd muxpay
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
apps/api            NestJS app: HTTP API, indexer, webhook worker
apps/dashboard      Dashboard (Vite + React: overview, payments, customers, settings)
apps/landing        The site: landing page and SDK documentation (static HTML and CSS)
packages/stellar    Stellar integration: RPC client, W address codec, SAC event parser, vault verification
packages/shared     Zod schemas, error codes, webhook events and signatures
packages/sdk        TypeScript SDK, webhook verification and the sender helper
packages/config     TS / lint presets
contracts/vault     Soroban vault (Rust)
infrastructure/     Dockerfile, scripts                        (docker-compose.yml at the root)
tests/              fixtures and the plans for integration and e2e tests (the e2e automation, QA-04, is `npm run demo:e2e`, see the runbook)
docs/               research, product, architecture, security, operations, demo, planning
planning/           machine-readable issue, label and milestone manifests
scripts/            demo scenario, testnet setup, vault deploy, planning tool, docs check
.github/            templates, CI
```

## Roadmap

Hackathon MVP (2026-12-18 → 2026-12-29) → hardening → product breadth → ecosystem. See [roadmap](docs/product/roadmap.md), [MVP scope](docs/product/mvp-scope.md) and the [execution plan](docs/planning/execution-plan.md), which states plainly that the full P0 list exceeds one or two builders' capacity and defines a cut ladder.

## Project board

Execution is tracked on the public [MuxPay board](https://github.com/users/wallace-mht/projects/1) (a personal project of `wallace-mht`, because GitHub refused to create it under the organization): Backlog → Ready → In progress → In review → Done, with Priority, Milestone and Estimate fields, and views by priority and by milestone. The board is generated and verified from the manifests by `python3 scripts/planning/github_planning.py board --repo Astreus-J/muxpay --owner wallace-mht`; see [GitHub setup](docs/planning/github-setup.md#project-board).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). English only, conventional commits, no secrets, honest status. Security reports: [SECURITY.md](SECURITY.md).

## License

Apache License 2.0. See [LICENSE](LICENSE).
