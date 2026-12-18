# MVP Scope

Window: **2026-12-18 to 2026-12-29** (deadline 20:00 UTC; plan to submit by 12:00 UTC). 12 working days, today is day 0. Assumed capacity: 1–2 builders. If capacity is different, the cut list below is the lever.

## The value proposition the MVP must prove

> A company can register customers, generate payment destinations, receive payments through Stellar, automatically identify the corresponding customer, and retrieve payment information through an API.

Demonstrated on **Stellar testnet** with real Protocol 30 transactions (see [demo plan](../demo/demo-plan.md)). Not mocked.

## In scope (P0)

| Area | Included |
|---|---|
| Contract | Minimal `MuxPayVault`: init with roles, owner `withdraw`, operator `sweep` to treasury only. Unit tests. Testnet deploy script. |
| Stellar | RPC client wrapper, `W…` derivation and validation, SAC event parser (`transfer`, `mint`, plain and muxed shapes), asset registry for one demo asset. |
| Indexer | `getEvents` polling with cursor; atomic checkpointing; raw event persistence; replay-safe; restart recovery; unattributed capture. |
| Engine | Identification by `(vault, id)`; payment status; append-only subledger; per-customer history and balance. |
| API | `/v1` tenants (seeded), API key auth, customers, vaults, assets, destinations, payments, webhooks endpoints; OpenAPI. |
| Webhooks | Event catalog, HMAC signature, retries with backoff, delivery attempts stored. |
| SDK | TypeScript client for customers, destinations, payments; webhook verification helper. |
| Quality | Unit and integration tests for indexer idempotency and ledger; a testnet integration test of the CAP-84 flow; CI. |
| Demo | Scripted scenario, evidence capture, runbook. |

## Important but cut-able (P1), in cut order (cut the first line first)

1. Read-only dashboard (live feed, customers, payment detail).
2. Delivery-log query endpoint and API rate limiting.
3. Audit log.
4. Reconciliation endpoint.
5. Vault movements: outflows and clawbacks recorded and surfaced in reconciliation (I-09).
6. Idempotency keys on API mutations (indexer idempotency is P0 and is **not** cut).

## Out of scope for the MVP (P2/P3)

Payment requests and invoice states; manual reversal; `M…` and memo deposits; unsigned sweep builders; Postgres RLS; mainnet; hosted deployment; multi-region; Galexie backfill; non-SAC tokens; multi-network tenants; user login for the dashboard beyond an API key.

## Is a dashboard necessary?

**No for the thesis, yes for the demo's impact — but only if the API is done first.** The value being proved is infrastructure: identification, idempotency, webhooks, SDK. A developer-focused demo (SDK script plus a live terminal feed and a webhook receiver) proves it completely. A small read-only dashboard makes the recording legible to non-engineers and judges.

Decision gate: **2026-12-24 (end of Payment Processing milestone)**. If all P0 API endpoints for customers, destinations and payments pass integration tests, start the dashboard (target: three screens, one day, no auth beyond a pasted API key). Otherwise skip it and ship a terminal live feed.

## What we will not claim

- That MuxPay is the first CAP-84 project (it is not; see [competitive positioning](competitive-positioning.md)).
- Mainnet readiness, security audit, regulatory compliance.
- That wallets can already pay `W…` addresses (unverified, TR-01).

## Definition of Done for the MVP

1. The demo scenario runs end to end from a clean checkout following the runbook, on testnet.
2. Killing and restarting the indexer mid-run produces zero duplicate payments or ledger entries (test evidence attached).
3. Replaying a ledger range produces identical records (test evidence attached).
4. Webhook receiver validates the signature using the SDK helper.
5. README states the status of each feature honestly.
6. Evidence package complete (see demo plan).
