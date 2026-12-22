# @muxpay/shared

Status: **In progress** (webhook event catalog, W-01; webhook signatures, W-04).

Zod schemas, DTO types, error codes and the webhook event catalog shared by the API, worker and SDK.

## Webhook events

`src/webhooks/schemas.ts` defines the wire contract from ADR-0012 (version `v1`):

- Envelope: `{ id: "evt_…", type, api_version: "v1", created_at, data }`.
- `payment.confirmed`: payment with `status: "confirmed"` and a `customerId`; `destinationId` is `null` for a payment assigned to a customer by hand (P-07).
- `payment.unattributed`: payment with `status: "unattributed"`; `customerId` and `destinationId` are `null`.
- `payment.reversed`: payment with `status: "reversed"` (P-05); it keeps its `customerId` and `destinationId`, which are `null` when it was never attributed.
- `reconciliation.mismatch`: `vaultId`, `assetId`, `onChainBalance`, `subledgerBalance`, `difference`, `indexedLedger`, `chainLedger` and candidate `causes` (`unindexed_ledger`, `unattributed`, `clawback`; may be empty). `difference` must equal `onChainBalance - subledgerBalance` and is never zero.

Amounts and balances are base-unit decimal strings, never JSON numbers, and fit a Stellar `i128` (at most 2^127 - 1). Within `v1`, new fields are additive: the schemas ignore unknown envelope and data fields so older consumers keep working.

`parseWebhookEvent(input)` accepts a raw JSON body or an already decoded value and returns a typed `WebhookEvent`. Unknown event types are rejected by `WebhookEventParseError` with the offending type (JSON-escaped, truncated to 64 characters) and the supported catalog in the message; schema failures list each path and reason, and never echo the payload. This is the helper the SDK and worker share after verifying the signature.

### Signatures

`src/webhooks/signature.ts` signs and verifies `MuxPay-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>` ([webhook security](../../docs/security/webhook-security.md)):

- `signWebhook(rawBody, secrets, timestamp)` builds the header, with one `v1` per secret for a rotation window.
- `verifyWebhookSignature(rawBody, header, secret, { now, toleranceSeconds })` takes the **raw** body (string or bytes, never a parsed object). It rejects a timestamp more than 300 s from now in either direction and accepts any matching `v1`, compared in constant time. Failures throw `WebhookSignatureError` with a stable `code` (`raw_body_required`, `invalid_secret`, `malformed_header`, `timestamp_out_of_tolerance`, `no_matching_signature`) and never include the body, secret or signatures.
- `verifyWebhook(...)` verifies, then returns the typed event from `parseWebhookEvent`.

`fixtures/webhooks/signature-vectors.json` holds the published vectors, computed independently of this code; the signer and verifier tests both run them.

Fixtures live in `fixtures/webhooks/`; tests cover round-trips, additive fields, each field's rules, unknown event types and that errors never echo the payload. Run them from the repository root with `npm test`.

Related issues: W-01, W-04, F-08
