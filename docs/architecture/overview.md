# Architecture Overview

Status: design, and the hackathon MVP slice is built on it: see the status table of the [README](../../README.md) for what exists and how it was checked. Parts of this page that the table does not list (for example the production topology) are still design. Decisions are recorded as ADRs in [`decisions/`](decisions/README.md).

## Shape

A **modular monolith** in a TypeScript monorepo, one Soroban contract, one Postgres, one Redis. The same NestJS codebase runs as three processes (HTTP API, indexer, webhook worker). There are no microservices.

```mermaid
flowchart LR
  subgraph Tenant
    TS[Tenant server<br/>+ SDK]
    WR[Webhook receiver]
    OW[Owner key<br/>signs on their side]
  end
  subgraph MuxPay
    API[api<br/>NestJS HTTP /v1]
    IDX[indexer<br/>NestJS worker]
    WK[worker<br/>BullMQ webhook delivery]
    PG[(PostgreSQL)]
    RD[(Redis)]
  end
  subgraph Stellar
    RPC[Stellar RPC<br/>getEvents / getHealth / getLedgerEntries]
    V[MuxPayVault<br/>Soroban contract]
    SAC[Stellar Asset Contract]
  end
  Payer[Payer<br/>script or contract account] -->|transfer to W…| SAC
  SAC -->|credits C…, emits event with to_muxed_id| V
  TS -->|REST + API key| API
  API --> PG
  IDX -->|poll| RPC
  IDX -->|one DB transaction per page| PG
  IDX -->|outbox row| PG
  WK -->|reads outbox| PG
  WK --> RD
  WK -->|signed POST| WR
  OW -->|deploy, withdraw| V
  RPC --- V
  RPC --- SAC
```

## On-chain versus off-chain

| Concern | Where | Why |
|---|---|---|
| Custody of funds | **On-chain**, vault contract balance in the SAC | Only the chain can hold value |
| Withdrawal authority | **On-chain**, vault `withdraw` (owner) and `sweep` (operator → treasury) | SAC runs no receiver code (VF-09): without a withdraw path funds are stuck |
| Address derivation (`W…`) | Off-chain, pure function | Costs nothing; no transaction |
| Attribution of a payment to a customer | **Off-chain**, derived from events | The id is not stored on the ledger (CAP-84) |
| Customers, tenants, API keys | Off-chain | Not chain data |
| Subledger | Off-chain, append-only, tied to event ids | Auditable and reconcilable to the chain |
| Notifications | Off-chain | |

Rule: **chain is the truth for money; MuxPay is the truth for attribution.** The subledger never overrides the chain balance; reconciliation exposes disagreement.

## Component map

| Component | Path | Responsibility |
|---|---|---|
| API | `apps/api` (entry `main`) | HTTP, auth, validation, OpenAPI, use cases |
| Indexer | `apps/api` (entry `indexer`) | Event ingestion, identification, ledger posting, outbox |
| Worker | `apps/api` (entry `worker`) | Webhook delivery and retries |
| Stellar library | `packages/stellar` | RPC client, `W…`, event parser, vault verification. No Nest dependency |
| Shared | `packages/shared` | Zod schemas, DTO types, error codes, event catalog |
| SDK | `packages/sdk` | Typed client for tenants |
| Config presets | `packages/config` | tsconfig, eslint presets |
| Vault contract | `contracts/vault` | Rust, Soroban |
| Dashboard | `apps/dashboard` | Optional UI (P1): reads by default; with an admin key, Settings manages webhook endpoints and API keys |

## Key decisions at a glance

| Topic | Decision | ADR |
|---|---|---|
| Language/framework | TypeScript, NestJS | 0001, 0002 |
| Data | PostgreSQL + Prisma, raw SQL for constraints | 0003 |
| Async | Postgres outbox as truth; BullMQ for delivery | 0004 |
| Validation | Zod | 0005 |
| Contract | Minimal vault; no per-customer on-chain state | 0006 |
| Indexing | RPC `getEvents` polling, in-process matching, atomic cursor | 0007 |
| Identification | One vault per tenant, sequential ids, `W…` derived | 0008 |
| SDK | Fetch-based, dual ESM/CJS, typed errors | 0009 |
| Repo | Monorepo with npm workspaces | 0010 |
| API versioning | URI `/v1`, additive changes | 0011 |
| Webhooks | Outbox, HMAC, backoff schedule | 0012 |
| Signing | Non-custodial, MuxPay never signs | 0013 |
| Git workflow | Gitflow (`main`, `develop`, `feature/*`, `release/*`, `hotfix/*`), SemVer tags | 0014 |
| Subledger | Append-only balanced journal | 0015 |
| Tenant isolation, second layer | Postgres row-level security with a per-transaction tenant | 0016 |

## Reading order

[system-design](system-design.md) → [indexer](indexer-architecture.md) → [database](database-design.md) → [backend](backend-architecture.md) → [smart contract](smart-contract-architecture.md) → [SDK](sdk-architecture.md) → [security](security-architecture.md) → [integration](integration-architecture.md) → [deployment](deployment-architecture.md).
