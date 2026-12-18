# ADR-0012: Webhook delivery, signing and retry strategy

Status: Proposed · Date: 2026-12-17

## Context
Tenants need reliable, verifiable notifications. Delivery to external HTTP endpoints is inherently at-least-once.

## Decision
- **Outbox**: event rows are written in the same transaction as the payment.
- **Fan-out** to each active endpoint subscribed to the event type, one `webhook_deliveries` row per (event, endpoint).
- **Signature**: header `MuxPay-Signature: t=<unix>,v1=<hex(HMAC-SHA256(secret, t + "." + rawBody))>`; tolerance 300 s on verify. During secret rotation both `v1` values may be sent.
- **Payload**: `{ id: "evt_…", type, api_version, created_at, data }`. `id` is stable across retries and is the tenant's deduplication key.
- **Retry schedule** (after the first attempt): 10 s, 1 min, 5 min, 30 min, 2 h, 6 h, 12 h, 24 h, each with ±20% jitter; then `failed`. Success is any `2xx` within 10 s. `3xx` is not followed. `410 Gone` disables the endpoint.
- **Delivery log**: each attempt stored; query endpoint P1; manual redelivery P2.
- **Guarantee statement**: at-least-once, unordered across events.

## Alternatives considered
- **Exponential backoff without a fixed schedule**: harder to document and test.
- **Exactly-once**: not achievable over HTTP; we provide idempotent consumption instead.
- **Ordered delivery per customer**: complexity and head-of-line blocking; not promised.

## Consequences
+ Predictable, documented, testable with a fake clock.
− Tenants must deduplicate and tolerate reordering; the SDK documents this.
