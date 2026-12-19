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

## Amendment 2026-12-19 (W-03, the outbox)
- **`from` may be `null`.** A mint has no sender, the payments API already says `from: null` for it, and the schema of W-01 required a string, so a mint into a vault could not have been announced. `data.from` is now `string | null` in `payment.confirmed` and `payment.unattributed`. Nothing was published against v1 yet, so no consumer reads it as a string.
- **The stored `payload` is the whole envelope.** Retries and manual redelivery send the stored bytes; `id` and `created_at` are fixed when the event is written, not when it is sent.
- **Event ids** are `evt_` + 32 hex characters: the creation time in milliseconds, then 80 random bits, so they sort by age.
- **Fan-out is a snapshot at write time.** An endpoint created later gets no past event; one disabled later keeps its deliveries, and W-05 decides whether to send them.
- **One event per payment and type.** The dedupe key is `<type>:<payment id>`, enforced by the table, not only by the code.

