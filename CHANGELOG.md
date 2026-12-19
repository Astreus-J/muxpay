# Changelog

All notable changes are documented here. Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Versioning: [SemVer](https://semver.org/) once the first release exists.

## [Unreleased]

### Added
- Webhook outbox (W-03): every payment the matcher books now queues its notification in the same transaction: a `webhook_events` row (`payment.confirmed` or `payment.unattributed`, the whole envelope, one per payment and type) and one `webhook_deliveries` row per active endpoint of the tenant subscribed to the type. A replay creates nothing, a page that fails before commit leaves nothing, an endpoint created later gets no past event. This is the `payment.unattributed` event that I-04 was waiting for. The webhook payload's `data.from` can be `null` (a mint), as the payments API already says.
- Retention gap handling in the indexer (I-06): the stream stops at a gap and skips nothing, shown in `chain_cursors.status` (`gap_from`, `gap_to`, `gap_detected_at`) and in `status().gap`; a gap is found from the node's `-32600` for a ledger behind its window and from the `oldestLedger` of every page (a page from a node that starts too late is not applied), while a ledger ahead of the tip stays an ordinary failure; at the window's one-ledger edge the loop asks by ledger (VF-51). `node dist/cli/accept-gap.js --to <ledger> --operator <name>` is the only way to give ledgers up: it refuses while an indexer runs, moves the cursor and writes an append-only `gap_acceptances` row (who, how many ledgers, cursors before and after).
- Webhook endpoints (W-02): `POST`, `GET` and `DELETE /v1/webhook-endpoints` behind the `admin` scope. The `whsec_` secret is returned once and stored only encrypted (AES-256-GCM, versioned key id, tenant-bound); URLs must be `https` and public. New table `webhook_endpoints`.
- Rate limiting (B-10): per IP before authentication and per API key after it, with a strict profile for management routes (`@StrictRateLimit()`); `429 rate_limited` with `Retry-After`; management routes fail closed when Redis is down, the rest fail open. Limits set by `RATE_LIMIT_*_PER_MINUTE`.
- RPC failure handling in the indexer (I-07): a `-32001` (scan too heavy) is answered by asking for fewer ledgers, halving from 5,000 down to one and growing back after three successes, without counting as a failure and without a cursor combined with a range; the loop drops events at or before its cursor from a re-read ledger; `status()` reports the span and the RPC endpoints' failover state; fault-injection tests (25 seeded schedules, and one against the real sink and Postgres) show failures then recovery give the complete event set once. Measurements in VF-50.
- `@muxpay/shared`: webhook signing and verification (W-04): `signWebhook`, `verifyWebhookSignature` and `verifyWebhook` over the raw body, HMAC-SHA256 with a 300 s tolerance, constant-time comparison, several `v1` values during rotation; published test vectors in `fixtures/webhooks/`.
- Unattributed payments are visible (I-04): `GET /v1/vaults/{id}/balances` shows what a vault holds per asset with the unattributed part apart, and tests follow a plain transfer and an unknown mux id from the chain event to `GET /v1/payments?status=unattributed`. The `payment.unattributed` webhook event comes with the outbox (W-03).
- Payments read API (B-07): `GET /v1/payments` with `customerId`, `status`, `assetId`, `vaultId` and `from`/`to` filters and cursor pagination, `GET /v1/payments/{id}` with `txHash`, `ledger` and `eventId`, and `GET /v1/customers/{id}/balances` from the ledger postings. Amounts are strings and another tenant's ids answer 404. The tenant-scoped client gains `payment` and `posting`.
- Payment matcher (I-03): every new transfer or mint into a followed vault becomes a `payments` row and its journal posting in the page transaction, `confirmed` with the customer when `(vault, mux id)` is a destination and `unattributed` otherwise; transfers to other addresses, to unverified vaults or of assets the vault does not hold are ignored and stay in `raw_events`. The `payments` table keeps tenants apart with composite foreign keys, links to `raw_events`, `vault_assets` and the vault's network, and its chain facts are immutable. `journals.payment_id` now references `payments`.
- `@muxpay/sdk`: dual ESM and CommonJS build with an `exports` map, no runtime dependencies, typed error hierarchy and type re-exports from `@muxpay/shared`; the API error codes move to `@muxpay/shared` (K-01).
- Dependabot (F-10): weekly pull requests for npm, Cargo, Docker, Compose and GitHub Actions, minor and patch grouped, a 3-day release cooldown, Conventional Commit titles; a dependency policy with severities and response times in CONTRIBUTING; a structure test for the config. GitHub security alerts and Dependabot security updates enabled in the repository settings.
- Indexer persistence (I-02): `raw_events` and `chain_cursors` tables; each page is one transaction (raw events with `ON CONFLICT DO NOTHING`, the matcher hook for the newly inserted events only, the cursor last); a Postgres advisory lock makes the indexer single-writer per stream, with a compare-and-swap on the cursor as a second line of defence; a lost lock or moved cursor ends the process with exit code 1. `raw_events` is append-only.
- Indexer poll loop (I-01): requests transfer and mint events of the registered SACs (up to 25 per call), pages in order with the RPC cursor, keeps going through empty pages until the tip, sleeps with jitter, backs off on failures and shuts down after the page in hand. Events are not stored until I-02. `@muxpay/stellar` gains `buildSacEventFilters` and event id helpers (VF-49).
- Workspace libraries compile to `dist/` and are imported by package name from `apps/api`; `build:packages`, Dockerfile and test aliases updated (prerequisite of I-01).
- `@muxpay/stellar`: typed RPC client with per-call timeout, bounded retries with jitter, ordered failover and typed errors for gaps, limits and bad requests; real testnet responses as fixtures (S-01).
- `@muxpay/stellar`: SAC `transfer` and `mint` event parser with real testnet fixtures; unknown shapes are reported, never guessed (S-03).
- `@muxpay/stellar`: `W...` muxed contract address codec with SEP-23 vectors (S-02).
- Audit of the planning deliverables and B-03 (`docs/security/audit-2026-12-18.md`) and a timing measurement tool.
- Planning phase: research, product, architecture, security and operations documentation.
- 15 architecture decision records (all *Proposed*).
- Planning manifests for 101 issues, 24 labels and 9 milestones, with a validation and apply tool.
- Repository scaffolding: license, contributing guide, security policy, GitHub templates, documentation CI check.

### Fixed
- API key checks now run the same queries for every credential, shrinking the timing gap between an unknown and a known key prefix from 680 µs to about 100 µs.
- The `Bearer` scheme is matched case-insensitively.
- `npm audit` reports 0 vulnerabilities: `effect` pinned to 3.22.6 (ReDoS in a transitive Prisma CLI dependency).

### Not yet implemented
- Everything functional: contract, indexer, API, SDK, webhooks, dashboard. See the status table in the README.
