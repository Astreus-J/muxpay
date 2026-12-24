# Security review of authentication, tenant isolation and webhooks (QA-09)

Status: **Done for the MVP** (2026-12-24, `develop` after S-04). Scope: threats T-05 (unauthorized access), T-06 (webhook spoofing and replay), T-07 (tenant data leakage) and T-11 (SSRF), as asked by issue #98. It is a focused review with negative tests, not a certification. What was run is listed so a reader can repeat it.

**Result: no high or medium finding open.** Two low findings were found and fixed; four observations are accepted or documented, none needs a change before the freeze.

## 1. Method

| What | How |
|---|---|
| Code read | `auth/` (key format, hashing, guard, scopes), `database/tenant-db.ts` (the tenant-scoped client and the row-level security session), every service that holds the raw `PrismaService` (`destinations`, `corrections`, `reconciliation`, `registry`, `webhooks`, `idempotency`), `webhooks/webhook-url.ts`, `webhooks/delivery/safe-http.ts`, `packages/shared/src/webhooks/signature.ts`, `bootstrap.ts` |
| Cross-tenant, every route | `apps/api/src/security/route-matrix.integration.test.ts`. The list of operations comes from `docs/api/openapi.json`, so a route added later fails a completeness test until it is classified. Tenant B, with every scope, names tenant A's ids in the path, the body or a filter on all 26 operations under `/v1` (28 requests: some operations are attacked twice, with each of the two ids they take); each id route and body reference must answer `404 not_found`, each list must not contain one of A's ids, and afterwards a snapshot of A's rows (customer, vault, destinations, payment, endpoint, delivery, journals, postings, audit entries, events) must be identical |
| Scopes | The same file: a `read` key on every non-GET, a key without `read` on every GET, a `read`+`write` key on exactly the admin operations (nine), and an `admin`-only key on every operation: 403 each |
| Hostile input | `apps/api/src/security/hostile-input.integration.test.ts`: malformed JSON, an array body, a 1 MB body, a text body, an empty body, page sizes above the cap, negative and non-numeric, a garbage cursor, ids that are not UUIDs, SQL-shaped and NUL ids, unknown path and method, no key, `__proto__` in the body. Each answers with a problem document and its expected status, with no stack, SQL, path or framework name, and with the security headers |
| SSRF | A probe of 31 URL forms against `validateWebhookUrl` (decimal, hex and octal IPv4, `127.1`, IPv4-mapped, translated, NAT64, 6to4 and Teredo IPv6, unicode digits and dots, credentials, `localhost.`), then the existing `safe-http` tests read for the delivery side |
| Signatures | `signature.ts` and its tests read for edge cases (below) |
| Timing of key checks | Not repeated: the measurement of 2026-12-18 (`audit-2026-12-18.md`, finding 1) stands, and the code path it measured is unchanged (`api-key.service.ts` has the same two queries and one constant-time compare for every credential) |
| Strength of the new tests | 16 hand-written mutants (13 real, plus one no-op control and two that a second layer still stops): see section 4 |

## 2. Findings

| ID | Severity | Finding | Status |
|---|---|---|---|
| QA09-1 | Low | `docs/security/api-security.md` said the API sends `X-Content-Type-Options: nosniff`. It did not, and answers that carry customer data and a webhook secret (once) had no `Cache-Control`, so a cache between the API and the caller could keep them | **Fixed**: `common/security-headers.ts` sets `X-Content-Type-Options: nosniff` and `Cache-Control: no-store` before routing, so errors, a refused body and the health probes have them too. HSTS is left to what ends TLS, and the document says so |
| QA09-2 | Low | The webhook URL check did not block IPv4-translated IPv6 addresses (`::ffff:0:a.b.c.d`, RFC 2765). A translator on the path would deliver to the IPv4 address inside, such as `127.0.0.1` or `169.254.169.254`. Nothing was reachable in the demo; the gap is in the list | **Fixed**: `::ffff:0:0:0/96` is blocked at registration and at delivery (both use `isBlockedAddress`); the IPv4-mapped form was already read as IPv4 and stays so |
| QA09-3 | Low (documentation) | `api-security.md` said `Idempotency-Key` is required on `POST`s. The API treats it as optional; the SDK always sends one | **Fixed in the document**. Without a key a retried `POST /v1/destinations` takes another mux id: a gap, never a loss, since ids are not reused |
| QA09-4 | Observation | The per-IP rate limit uses the TCP peer address. Behind a reverse proxy every client shares the proxy's address until a trusted `X-Forwarded-For` setting exists | **Accepted for the MVP**, already stated in `api-security.md`. The per-key limits are unaffected. A deployment behind a proxy needs that setting before it relies on the IP limit |
| QA09-5 | Observation | A duplicated `Authorization` header authenticates with the first value (Node's behaviour). A proxy that picks the other one could disagree | **Accepted**, from the 2026-12-18 audit; unchanged |
| QA09-6 | Observation | Hostnames are not resolved at registration: `127.0.0.1.nip.io` or `metadata.google.internal` register, and are refused when the delivery worker resolves them (`safe-http.ts`: every resolved address is checked, the connection is pinned to the checked addresses, no redirects) | **By design** (the address can change after registration); delivery side covered by the 36 tests of `safe-http.test.ts`, including a name that resolves to a private address, one of several answers private, a second lookup that must not happen, and a redirect to a private address |
| QA09-7 | Observation | The error body for malformed JSON repeats the parser's message (position and expected token). No path, stack or SQL | **Accepted** |

Nothing was found in: the cross-tenant matrix (all 28 attacks answered `404`, a list without any of A's ids, or a reply about B's own data, and tenant A's data was identical afterwards), the scope matrix, key handling (HMAC-SHA256 with a pepper, `timingSafeEqual`, one code path for every bad credential), signatures (below), or hostile input (every case a `4xx` problem document).

## 3. What the review checked and found sound

- **Tenant fences.** The first is `TenantDbService.forTenant`: default deny, the tenant ANDed into every filter, a `where` or `data` that names another tenant refused, eleven models and no raw queries. The second is row-level security inside the same transaction as the query (`SET LOCAL ROLE muxpay_tenant`, ADR-0016). The third is the composite foreign keys that include `tenant_id`. The services that keep the raw `PrismaService` (destinations, corrections, reconciliation) all read the tenant's rows through `forTenant` first, so another tenant's id is a `404` before they write. Two mutants that removed that first check (adjustment customer, reversal pre-check) still got `404`, from the second fence: the defence in depth works, and the matrix would catch the loss of all of them.
- **Scopes.** `read` for GET, `write` for the other methods, `admin` on top for the nine operations listed in the test (assets, vaults and their assets, adjustments, reversal, and the four webhook-endpoint routes). `reconciliations` and `redeliver` need `write` and the strict limit, as documented.
- **Vault squatting (T-09).** Registering a vault another tenant owns answers `409` or `422` with no tenant id.
- **Signatures (T-06).** Raw bytes only (a parsed body is refused), `t` and every `v1` strictly parsed (one `t`, 64 lowercase hex, 1024 characters at most, leading zeros and signs refused), a replay window of 300 s in both directions that cannot be skipped by an invalid clock, constant-time comparison over all candidate signatures, errors that never contain body, secret or signature. Dual signing during rotation sends one `v1` per secret.
- **Secrets at rest and in answers.** Webhook secrets are sealed with AES-256-GCM bound to the tenant; lists never return them; the matrix found no `secretCiphertext` in any answer to tenant B.

## 4. Strength of the tests

16 hand-written mutants over the new tests and fixes: the security headers middleware (not mounted, each header removed, `next` not called), the translated-range block (removed, too narrow), the guard (a write needing only `read`, the extra scope ignored), `@RequireScope("admin")` removed from `POST /v1/assets` and `POST /v1/vaults`, the tenant-scoped lookups of destinations (customer, vault) and adjustments (vault) replaced by global ones. 13 are caught. The survivors: one no-op control, and the two that a second fence stops (above). Each is a real change of behaviour that the first fence prevents and another fence also prevents.

## 5. Not covered

- No external penetration test, and no fuzzing beyond the cases listed.
- The timing measurement was not repeated today.
- The dashboard has no authentication yet (D-02) and was not reviewed.
- Redis failure behaviour of the rate limiter was read in the document, not tested here.
- Mainnet, KMS-held encryption keys and the TLS terminator are outside the MVP.
