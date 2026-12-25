# API Security

## Authentication

- Header: `Authorization: Bearer mpk_<prefix>_<secret>`. The scheme name is case-insensitive (RFC 7235); the key is not. A request carrying several `Authorization` headers is judged by the first one, which is what Node.js keeps. `prefix` is 12 lowercase hex characters (public, `UNIQUE`), `secret` is 64 lowercase hex characters (256 random bits). Hex has no `_`, so the key splits unambiguously; any other shape is rejected before the database is touched.
- Lookup by `prefix`; verify `HMAC-SHA256(API_KEY_PEPPER, fullKey)` equals `key_hash` with `crypto.timingSafeEqual`. `API_KEY_PEPPER` must be at least 32 characters, and the `.env.example` placeholder is refused when `NODE_ENV=production`. Changing the pepper invalidates every key.
- Reject revoked or expired keys (a key is expired at its `expires_at` instant, not after it); update `last_used_at` at most once per minute per key (an in-memory check plus a `WHERE last_used_at < now - 1 min` condition, so several processes still write once a minute).
- Missing header, malformed key, unknown prefix, wrong secret, revoked key and expired key all get the **same** `401`: same status, body (apart from `requestId`) and `WWW-Authenticate: Bearer realm="muxpay"`. Every request runs the same work: one HMAC, two queries (`api_keys` by prefix, `tenants` by id; placeholders when there is nothing to look up) and one constant-time comparison. Measured on loopback (`infrastructure/scripts/auth-timing.py`, 600 interleaved rounds, three runs): a known prefix with a wrong secret is about 100 µs (5%) slower than an unknown prefix, and the two are not separable by quartiles. Before this equalisation the gap was 680 µs. A residual gap remains and is accepted because the prefix is public; see [the audit](audit-2026-12-18.md).
- A valid key of a suspended tenant gets `403 forbidden`: the key is genuine, so naming the reason leaks nothing.
- Keys are shown once at creation (`node dist/cli/seed-tenant.js`, or `POST /v1/api-keys` with an `admin` key, which refuses `Idempotency-Key` and answers `no-store`; a key cannot revoke itself). Only the prefix and the HMAC are stored; neither the secret nor the full key is ever logged (the `Authorization` header is redacted and the request logger does not record headers).

## Authorization

Scopes: `read` (GET, HEAD, OPTIONS), `write` (POST/PATCH/PUT/DELETE on tenant resources), `admin` (key, webhook endpoint, asset and vault management, via `@RequireScope("admin")`; it comes on top of `write`). Scopes are explicit and do not imply each other: a key that should write and read has both. Tenant is derived from the key, never from a request parameter.

The guard is global (`APP_GUARD`): every HTTP route needs a valid key unless it is marked `@Public()`. Today the public routes are `/health/live`, `/health/ready` and the OpenAPI document at `/v1/openapi.json` (served by the Swagger module outside Nest's guards; it holds no tenant data, but it is the one `/v1` URL without a key).

## Tenant isolation

Services require `TenantContext`; queries include `tenant_id`, and Postgres row-level security (ADR-0016) hides other tenants' rows from the tenant role even when a query leaves it out; foreign ids return `404`. Cross-tenant integration tests cover every resource. RLS later (FR-22).

How it is enforced in code (B-03): feature code never receives the raw `PrismaService`. It calls `TenantDbService.forTenant(ctx)`, which returns a client with eleven models (`customer`, `vault`, `destination`, `apiKey`, `payment`, `posting`, `webhookEndpoint`, `webhookDelivery`, `webhookAttempt`, `idempotencyKey`, `auditLog`) and nothing else: no raw SQL, no transactions, no tenants or global tables, and no event payloads. A Prisma extension adds `tenant_id` to every read, update and delete, forces it on every create and upsert, rejects any `where` or `data` that names another tenant (including compound keys such as `tenantId_externalId`), and **denies any operation it does not list** instead of running it unscoped. Tests assert that the SQL of each allowed operation contains `tenant_id`. The composite foreign keys from B-02 stay as the last line of defence for nested writes and for `destination` references. Limits: the extension cannot see inside nested relation writes, and `ApiKeyService.authenticate` is the one place that reads `api_keys` without a tenant (it has to, to find the tenant). A transactional variant is not exposed yet; it arrives with the first service that needs it (destination creation with `allocateMuxId`).

## Input validation

Strict Zod schemas; unknown properties rejected; max body 256 KB; string length limits; `externalId` pattern; address and amount validated with Stellar SDK and bigint parsers; pagination `limit` ≤ 100.

## Rate limiting

Redis-backed fixed one-minute windows (an atomic Lua script, keys `muxpay:rl:*`): default 120 requests/min per key, 600/min per IP; stricter on key and endpoint management (10/min per key, on top of the default). `429 rate_limited` with `Retry-After` in whole seconds. Values are starting points, to be measured, and are set with `RATE_LIMIT_KEY_PER_MINUTE`, `RATE_LIMIT_IP_PER_MINUTE` and `RATE_LIMIT_STRICT_PER_MINUTE`.

- Order: the IP limit runs before authentication, so traffic without a valid key is bounded too; the key limits run after it.
- Management routes are marked with `@StrictRateLimit()` (method or controller).
- Health probes (`/health/live`, `/health/ready`) are marked `@SkipIpRateLimit()`: orchestrators and load balancers often probe from the same address as real traffic, and a busy instance must not look unhealthy.
- Redis failure: management routes fail **closed** (`503 service_unavailable`); every other route fails **open**, because Redis is a protection layer, not a dependency of reads, and the outage is logged at `warn` (without the client address or bucket name) and shows on `/health/ready`.
- The IP is the TCP peer address. Behind a reverse proxy every client shares the proxy's address, so the per-IP limit applies to the proxy as a whole until a trusted `X-Forwarded-For` setting exists.

## Idempotency

`Idempotency-Key` is accepted on the mutating `POST`s and is optional for the API (the SDK always sends one, and reuses it across retries). Without it a retried `POST /v1/destinations` takes another mux id: a gap, not a loss, because ids are never reused. Same key and body returns the stored response; same key with different body returns `422 idempotency_key_reuse`. Keys retained 24 h.

## Error hygiene

`application/problem+json`; stable `code`; `requestId`; no stack traces, SQL or internal hosts in any response.

## Transport and headers

TLS only outside local dev; the API does not end TLS itself, so `Strict-Transport-Security` is set by what does. The API sets `X-Content-Type-Options: nosniff` and `Cache-Control: no-store` on every answer, errors and health probes included (answers hold customer data and, once, a secret), and `X-Powered-By` is off. No CORS by default (the API is server-to-server; the dashboard origin is explicitly allow-listed), API docs UI disabled in production. The dashboard's Vite dev and preview servers proxy `/v1` to the local API, so it runs same-origin in development without enabling CORS; a deployed dashboard is either served behind the same origin as the API or its origin is explicitly allow-listed.

## Logging

Structured logs with `requestId`, `keyId`, `tenantId`; redact `authorization`, `x-api-key`, secrets. 

### Audit log (B-11)

`audit_log` records who changed what: `api_key.created` and `api_key.revoked` (from the command line: `actor_key_id` empty and the operator in `details`; from `POST` and `DELETE /v1/api-keys`: the key that made the request and its address, with the key's prefix and scopes in `details`, never the key) and `webhook_endpoint.created`, `webhook_endpoint.disabled` and `webhook_endpoint.secret_rotated` (the key that made the request and its address). Manual corrections of the ledger (`payment.reversed`, `payment.assigned`, `ledger.adjusted`, with the reason) are in it too; vault actions join the list when their routes exist (`AUDIT_ACTIONS` in `src/audit/audit.ts` is the closed vocabulary).

- **Append-only:** a trigger refuses `UPDATE`, `DELETE` and `TRUNCATE`, also for the table owner. The owner of the table can still drop the trigger, and a superuser can switch triggers off (`session_replication_role = replica`), so a production API should connect with a role that owns nothing; the migration role is the one that can change it.
- **No secrets:** `details` holds ids, names, scopes and counts. A webhook address is recorded as its host only, never the path or the query: URLs often carry a token, and what is written here can never be edited or removed; the resource id leads to the endpoint's own row. `recordAudit` refuses a detail whose name says it carries a secret (`secret`, `token`, `password`, `key`, `ciphertext`, ...), and the tests check that neither an API key nor a webhook secret reaches the table.
- **Same transaction for the command line:** a key and its entry are written together, so there is no key without a trace. For the routes the entry is written right after the change, in a second statement: a crash between the two loses the entry, not the change. Making it atomic needs a transaction on the tenant-scoped client (B-12 will need that too).
- **Kept for the tenant:** a tenant or an actor key that appears in the trail cannot be deleted.

## Checklist before any non-demo exposure

- [ ] Cross-tenant tests green  - [ ] Rate limits measured  - [ ] Secret scan green  - [ ] Dependency audit reviewed  - [ ] TLS in front  - [ ] Backups verified  - [ ] External review of auth code
