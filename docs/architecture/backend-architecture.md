# Backend Architecture

Status: design, built as the API, indexer and worker of the MVP. Stack versions verified 2026-12-17 (VF-20); compatibility checked in spike R-05 and by the build.

## Process model

One NestJS codebase in `apps/api`, three entry points sharing modules:

| Entry | Command | Role |
|---|---|---|
| `main.ts` | `node dist/main.js` | HTTP API |
| `indexer.ts` | `node dist/indexer` | Long-running ingestion loop (NestJS application context, no HTTP) |
| `worker.ts` | `node dist/worker` | BullMQ webhook delivery |

Same Docker image, different command. No inter-service network calls: communication is through Postgres (and Redis for queue scheduling).

## Modules

```
apps/api/src/
  common/        config, logging, error filter (RFC 9457), request id, pagination, idempotency
  tenancy/       tenants, api keys, auth guard, tenant context
  customers/
  assets/        asset registry (SAC)
  vaults/        registration, on-chain verification
  destinations/  mux id allocation, W… derivation
  payments/      read models, status
  ledger/        accounts, journals, postings (write API is internal, called by indexer)
  indexer/       poller, matcher, checkpointing
  webhooks/      endpoints, outbox, signing, dispatcher, delivery log
  reconciliation/ vault balance on chain versus the subledger, lag-aware (P-04)
  audit/         (P1)
  health/
  metrics/       indexer lag and outbox backlog read from Postgres: internal metrics listener, readiness `indexer` field (I-08)
```

Dependency rule: `payments`, `ledger`, `indexer`, `webhooks` depend on `packages/stellar` and `packages/shared`. Controllers never touch Prisma directly. Modules expose services; cross-module access goes through services, never through another module's tables.

## Layering

| Layer | Contains | Rule |
|---|---|---|
| Controller | HTTP concerns, DTO parsing (Zod), mapping to responses | No business logic |
| Service | Use cases, transactions | Receives `TenantContext`; every query is tenant-scoped |
| Repository | Prisma queries, raw SQL where needed | Only where it hides real complexity (ledger, allocation, outbox). Otherwise services use Prisma directly. Avoid wrapper repositories for plain CRUD |
| `packages/stellar` | Chain interaction | Pure, no Nest, no DB |

## Tenant context

An `ApiKeyGuard` resolves the key to `{ tenantId, scopes, keyId }` and attaches it to the request. Services require a `TenantContext` argument, so a forgotten tenant filter is a type error, not a runtime surprise. The indexer runs with a `SystemContext` and writes `tenant_id` derived from the matched vault.

## API conventions (details in [`docs/api/README.md`](../api/README.md))

- Base path `/v1`; additive changes only within a version (ADR-0011).
- Errors: RFC 9457 `application/problem+json` with stable `code` values from `packages/shared`.
- Pagination: cursor-based (`limit`, `cursor`), opaque cursors.
- Money: amounts as **decimal strings of base units** (stroops-like integers), never JSON numbers. Postgres `NUMERIC(39,0)` for `i128`.
- Ids: UUIDv7 for MuxPay entities; Stellar ids are strings.
- Idempotency: `Idempotency-Key` header on `POST` mutations.
- Request id: `X-Request-Id` accepted or generated; logged and returned.
- OpenAPI 3.0.0 generated from Zod schemas (`nestjs-zod`) and served at `/v1/openapi.json`; `/docs` UI in non-production only. The committed snapshot `docs/api/openapi.json` is checked by the snapshot test and validated with Redocly (`npm run openapi:snapshot`, `npm run openapi:lint`); public `/health/live` and `/health/ready` probes are documented as unversioned operations.

## Validation (ADR-0005)

Zod schemas live in `packages/shared` and are the single source for: request validation, response types, SDK types, OpenAPI. No `class-validator`.

## Error handling

A global exception filter maps domain errors (typed classes with `code`, `httpStatus`) to problem responses. Unknown errors become `500` with a request id, never the stack. All error classes extend `MuxPayError` from `packages/shared`.

## Logging and observability

Structured JSON logs (pino via `nestjs-pino`). Required fields: `requestId`, `tenantId` (when known), `keyId`, never the key or secrets. Redaction list configured centrally. Metrics (P1): indexer lag in ledgers, last indexed ledger, outbox depth, delivery failure count; exposed on `/internal/metrics` bound to localhost or a separate port.

## Configuration

`@nestjs/config` plus a Zod-validated env schema; process refuses to start on invalid config. `.env.example` lists every variable; no secrets in git.

## Testing approach

| Level | Tooling | Scope |
|---|---|---|
| Unit | Vitest | `packages/stellar`, matcher, journal balancing, signing |
| Integration | Vitest + Docker Postgres/Redis (Testcontainers or compose) | Indexer idempotency, allocation under concurrency, outbox, tenant isolation |
| Contract | `cargo test` + soroban testutils | Vault auth and limits |
| Testnet | Vitest, tagged `@testnet`, opt-in | CAP-84 flow end to end |
| E2E | Scripted demo scenario | Full stack |
