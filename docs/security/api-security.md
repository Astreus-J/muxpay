# API Security

## Authentication

- Header: `Authorization: Bearer mpk_<prefix>_<secret>`.
- Lookup by `prefix`; verify `HMAC-SHA256(API_KEY_PEPPER, fullKey)` equals `key_hash` with `crypto.timingSafeEqual`.
- Reject revoked or expired keys; update `last_used_at` at most once per minute per key.
- Responses never differentiate "unknown prefix" from "wrong secret" (`401`, same body and timing class).
- Keys are shown once at creation.

## Authorization

Scopes: `read` (GET), `write` (POST/PATCH/DELETE on tenant resources), `admin` (key and endpoint management). MVP enforces `read` vs `write` and reserves `admin`. Tenant is derived from the key, never from a request parameter.

## Tenant isolation

Services require `TenantContext`; queries include `tenant_id`; foreign ids return `404`. Cross-tenant integration tests cover every resource. RLS later (FR-22).

## Input validation

Strict Zod schemas; unknown properties rejected; max body 256 KB; string length limits; `externalId` pattern; address and amount validated with Stellar SDK and bigint parsers; pagination `limit` ≤ 100.

## Rate limiting

Redis-backed: default 120 requests/min per key, 600/min per IP; stricter on key and endpoint management (10/min). `429` with `Retry-After`. Values are starting points, to be measured.

## Idempotency

`Idempotency-Key` required for `POST` creating money-adjacent or addressable resources (destinations). Same key and body returns the stored response; same key with different body returns `422 idempotency_key_reuse`. Keys retained 24 h.

## Error hygiene

`application/problem+json`; stable `code`; `requestId`; no stack traces, SQL or internal hosts in any response.

## Transport and headers

TLS only outside local dev. `Strict-Transport-Security`, `X-Content-Type-Options: nosniff`, no CORS by default (the API is server-to-server; the dashboard origin is explicitly allow-listed), API docs UI disabled in production.

## Logging

Structured logs with `requestId`, `keyId`, `tenantId`; redact `authorization`, `x-api-key`, secrets. Audit log (P1) for key/endpoint/vault changes.

## Checklist before any non-demo exposure

- [ ] Cross-tenant tests green  - [ ] Rate limits measured  - [ ] Secret scan green  - [ ] Dependency audit reviewed  - [ ] TLS in front  - [ ] Backups verified  - [ ] External review of auth code
