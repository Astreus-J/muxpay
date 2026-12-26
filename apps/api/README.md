# apps/api

NestJS modular monolith with three entry points sharing one codebase (see [backend architecture](../../docs/architecture/backend-architecture.md)).

| Entry | Build output | Role |
|---|---|---|
| `src/main.ts` | `dist/main.js` | HTTP API on `PORT` (default 3000) |
| `src/indexer.ts` | `dist/indexer.js` | Application context, no HTTP. Polling loop over Stellar RPC `getEvents` ([indexer architecture](../../docs/architecture/indexer-architecture.md)); raw events and the cursor are stored one page per transaction under a single-writer lock (I-02); the matcher turns new events into payments and journal postings in the same transaction (I-03) |
| `src/worker.ts` | `dist/worker.js` | Application context, no HTTP. W-01 adds the delivery queue |

```bash
npm run build -w @muxpay/api
DATABASE_URL=postgresql://... REDIS_URL=redis://... npm run start:api -w @muxpay/api
npm test -- --project @muxpay/api                    # unit tests
npm run test:integration -- --project @muxpay/api    # database tests, needs DATABASE_URL
```

## Authentication and tenants

Every HTTP route needs `Authorization: Bearer mpk_<prefix>_<secret>` unless it is marked `@Public()`. Controllers get the caller with `@Tenant() ctx: TenantContext` and reach tenant data only through `TenantDbService.forTenant(ctx)`. Details and limits: [API security](../../docs/security/api-security.md).

Create a tenant and a key (printed once; needs `DATABASE_URL` and `API_KEY_PEPPER`):

```bash
node dist/cli/seed-tenant.js --name demo --scopes read,write --expires-in-days 30   # new tenant
node dist/cli/seed-tenant.js --tenant-id <uuid> --scopes read                       # extra key for a tenant
docker compose --profile app run --rm --no-deps api node dist/cli/seed-tenant.js --name demo   # inside compose
node dist/cli/revoke-key.js --key-id <uuid> --operator maria                       # revoke a key at once
```

Creating and revoking a key are written to the audit log, in the same transaction as the change; `--operator` says who ran the command. Revoking a revoked key changes nothing.

## Indexer gap

How far behind the indexer is, and how many webhooks wait (I-08):

```bash
node dist/cli/status.js                                   # lag, stream status, cursor age, outbox depth; exit 0 ok, 1 degraded/down, 2 unknown
curl -s http://127.0.0.1:$METRICS_PORT/internal/metrics   # Prometheus text, only when METRICS_PORT is set
```

When the node no longer serves the ledgers the indexer needs, the stream stops (`chain_cursors.status = 'gap'`) and skips nothing. To give those ledgers up on purpose, stop the indexer and run, with an explicit ledger and your name (both recorded):

```bash
node dist/cli/accept-gap.js --to <ledger> --operator "<your name>" --reason "<why>"
docker compose --profile app run --rm --no-deps indexer node dist/cli/accept-gap.js --to <ledger> --operator "<your name>"   # inside compose
```

It refuses while an indexer runs, for a stream that is not in a gap, and for a ledger that would skip nothing. See [the indexer architecture](../../docs/architecture/indexer-architecture.md) and the incident runbook.

Database: Prisma 7 with raw SQL appended to migrations (`prisma/`). `npm run db:migrate -w @muxpay/api` applies them; `npm run test:integration` runs the database tests, tagged `integration`, when `DATABASE_URL` points at a Postgres server (they create and drop their own databases, and are skipped locally without it, never in CI); `npm test` leaves them out. `prisma generate` runs before build, typecheck and every test command; the client is not committed.

Configuration: `src/common/config.ts` validates the environment at start; every variable, its default and its rule are in the [deployment architecture](../../docs/architecture/deployment-architecture.md#environment-variables-names-stable-values-never-committed). Required: `DATABASE_URL`, `REDIS_URL`, `API_KEY_PEPPER`, `APP_ENCRYPTION_KEY`. Tests build an `AppConfig` with `testConfig()` from `src/common/test-config.ts`.

## What the bootstrap guarantees

- **Errors** are RFC 9457 `application/problem+json` with a stable `code` (`src/common/errors.ts`) and the request id. Client errors keep a useful `detail`; unexpected errors answer with a generic one, and the real error and stack go to the log only.
- **Request id**: `X-Request-Id` is accepted when it matches `[A-Za-z0-9._-]{8,64}`, otherwise generated; it is echoed on the response and added to every log line of the request.
- **Logs** are pino JSON. The request logger writes method, path (no query string), status and duration, never headers or bodies. `authorization`, `x-api-key`, `cookie`, `password`, `secret`, `signingSecret` and `apiKey` are redacted as a second line of defence.
- **Health**: `GET /health/live` never touches dependencies; `GET /health/ready` pings Postgres and Redis (2 s timeout each) and answers 503 with `{ status, checks }`, never the underlying error.
- **OpenAPI** is generated from the Zod schemas and served at `/v1/openapi.json`; the `/docs` UI is off in production. The committed snapshot lives at `docs/api/openapi.json`; `npm run openapi:snapshot` updates it and `npm run openapi:lint` validates it with Redocly (see [API reference](../../docs/api/README.md#openapi)). Public `/health/live` and `/health/ready` probes are documented with `security: []`.

## Writing code here

ES modules: relative imports end in `.js`. Inject with an explicit `@Inject(TOKEN)`: injection by class type under Vitest is unverified (VF-38). Validate bodies with `createZodDto`. Throw `AppException(status, ErrorCode.X, message)` for domain errors that need their own code; do not return error bodies by hand.

Related issues: B-01..B-11, I-01..I-09, W-02..W-06
