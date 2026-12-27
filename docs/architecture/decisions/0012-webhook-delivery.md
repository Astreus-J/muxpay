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

## Amendment 2026-12-22 (W-08, secret rotation)

- **The API rotates, the worker dual-signs.** `POST /v1/webhook-endpoints/{id}/rotate-secret` returns the new secret once (`Cache-Control: no-store`, `Idempotency-Key` refused, `admin` + `write`, strict rate limit) and copies the replaced sealed secret into `previous_secret_ciphertext` / `previous_secret_key_id` with `previous_secret_expires_at = now + WEBHOOK_SECRET_ROTATION_OVERLAP_SECONDS`. The variable defaults to `86400` (24 h), accepts `0` (no overlap, previous columns `NULL`) through `2592000` (30 days), and is read when rotating, so changing it affects later rotations only. A disabled endpoint gives `409 conflict`; unknown and foreign ids give `404`; the audit action is `webhook_endpoint.secret_rotated`.
- **Two `v1` values while the window is open.** The worker reads the endpoint on every attempt. If `previous_secret_expires_at > attempt time`, the header is `t=...,v1=<current>,v1=<previous>`; otherwise only the current secret is sent. Receivers accept either during the window (already the shared verifier's rule). At or after the expiry instant the previous secret is ignored and not opened.
- **One previous secret only.** Rotating again before the window closes replaces the previous secret with the one being replaced then; the agreement is "current and immediately previous", not an unbounded history.
- **Both secrets must open.** If the unexpired previous secret cannot be opened (missing or wrong key), the attempt fails like an unreadable current secret and is retried; it never sends a partial signature set. The log and error text still name no secret.
- **Database rule.** A migration adds CHECKs equivalent to the current-secret ones for the previous secret (minimum ciphertext length, key id shape, expiry strictly after `created_at`) and all-or-none on the three columns.

## Amendment 2026-12-19 (W-05, the delivery worker)
- **Nine attempts.** The schedule is the first attempt plus the eight waits, so a delivery gets nine tries over about two days (the waits add up to 44 h 36 min 10 s before jitter) and is `failed` after the ninth. `attempt_count` counts tries, the waits are indexed by it.
- **The jitter is uniform** over 80% to 120% of each wait, drawn per attempt.
- **Success is only a `2xx`.** `1xx`, `3xx`, `4xx` and `5xx` are failures and are retried, `410` excepted. No answer (timeout, refused connection, TLS failure, blocked address) is a failure too, recorded without a status.
- **`410 Gone`** records the attempt, sets the endpoint to `disabled` (with `disabled_at`) and ends that delivery as `failed` without retrying. The endpoint's other pending deliveries end the same way when their turn comes, without a request, because the worker reads the endpoint's status on every attempt. Re-enabling an endpoint is not part of this change.
- **A claim, not a lock.** One `UPDATE` takes a pending, due delivery, counts the attempt and moves `next_attempt_at` out by a 60 s lease; whoever gets the row sends. The lease is longer than the 10 s an attempt can take, so a repeated job, a second worker or the reconciler finds nothing due. A worker that dies mid-send leaves the lease to run out and the delivery is tried again: the guarantee stays at-least-once, under the same event id.
- **The result is written in one transaction** (the attempt row and the delivery's new state), and the delivery is changed only if it is still pending and still at the attempt count that was claimed, so a slow attempt cannot overwrite the decision of the one that took over.
- **`webhook_attempts` has an `attempt_number` and a `tenant_id`**, so the log of a delivery is ordered and the composite foreign key keeps an attempt in its delivery's tenant.
- **A secret that cannot be opened** (a missing or wrong `APP_ENCRYPTION_KEY`) sends nothing and counts as a failed attempt, so the delivery waits on the schedule while the operator fixes the key. The log says `the endpoint's signing secret could not be opened`.
- **The signature timestamp** is the time of the attempt, as `webhook-security.md` says; the body is the stored envelope, serialized as compact JSON, the same on every attempt (it is kept as `jsonb`, so the key order is Postgres's and does not change between attempts).

## Amendment 2026-12-22 (W-07, manual redelivery)
- **`POST /v1/webhook-deliveries/{id}/redeliver`** requeues a `failed` or `delivered` delivery by setting it back to `pending` with `next_attempt_at = now`; the same row, event, stored envelope and attempt log stay, so every manual redelivery keeps the same `MuxPay-Event-Id` and body and its attempt number continues from the log. A `pending` delivery and a disabled endpoint are refused with `409`; nothing is sent to a disabled endpoint.
- Manual redelivery takes the strict rate limit (10 per minute per key), needs `write`, and supports `Idempotency-Key`; accepted requests write `webhook_delivery.redelivered` to the audit trail without the URL, body or secret.
- Because the attempt log is append-only, a delivery that already used its nine scheduled attempts gets one manual attempt per request (attempt number 10 and up), not a fresh nine-attempt schedule.

## Amendment 2026-12-22 (P-07, manual assignment)
- **`destinationId` may be `null` in `payment.confirmed`.** A payment that arrived unattributed and was then assigned to a customer by an administrator was never paid to one of the customer's addresses, so it has no destination, and the payments API already says `destinationId: null` for it. The field is still required (never absent), and `customerId` is still required. Consumers that assumed a string must handle `null`.
