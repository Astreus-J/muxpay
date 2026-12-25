# Webhook Security

## Signing

```
MuxPay-Signature: t=1766000000,v1=5257a869…   (hex)
signed payload  = "<t>.<raw request body>"
v1              = HMAC-SHA256(endpointSecret, signed payload)
```

- `endpointSecret` is generated per endpoint (32 random bytes, `whsec_` + base64url), returned only by `POST /v1/webhook-endpoints` and `POST /v1/webhook-endpoints/{id}/rotate-secret`, and stored only encrypted: AES-256-GCM under `APP_ENCRYPTION_KEY`, with the key id beside it and the tenant id as associated data, so a ciphertext copied to another tenant's row does not open. The HMAC key is the whole secret string as UTF-8, prefix included. Rotating `APP_ENCRYPTION_KEY` is not wired yet: the store can open values sealed under older keys, but the configuration takes only the current one, so a place for previous keys is needed before the first rotation (later task).
- Endpoint URLs must be `https` and must not name a private, loopback, link-local, multicast or reserved address or a `localhost` name (`WEBHOOK_ALLOW_PRIVATE_TARGETS` lifts this in development only). Host names are resolved again at delivery, see *Endpoint safety* below.
- Receivers **must** use the raw body bytes, compare in constant time, and reject if `|now − t| > 300 s`.
- During the rotation overlap the header may carry two `v1` values (see *Rotation*); accept either.
- `t` is Unix seconds, written without leading zeros; `v1` is 64 lowercase hex characters. Other schemes in the header are ignored.
- Implementation: `signWebhook`, `verifyWebhookSignature` and `verifyWebhook` in `packages/shared/src/webhooks/signature.ts`. The delivery worker (W-05, `apps/api/src/webhooks/delivery/`) signs with `signWebhook` and the SDK's `verifyWebhook` (`@muxpay/sdk/webhooks`, K-06) verifies with the same checks, written without dependencies and tested against the shared signer. The local demo receiver (DM-02, `apps/api/src/cli/webhook-receiver.ts`) verifies with `verifyWebhook`, binds to `127.0.0.1` only and prints `ACCEPTED`/`REJECTED <reason>` lines without echoing the body, secret or signature; its tamper switch (`--tamper` or `POST /__demo/tamper/on` and `/off`) alters the body before verification to demonstrate rejection.
- Test vectors: [`packages/shared/fixtures/webhooks/signature-vectors.json`](../../packages/shared/fixtures/webhooks/signature-vectors.json), signing and verification cases (tolerance edges, tampered body, wrong secret, rotation, malformed headers), so any language can reimplement and check itself.

## Rotation

`POST /v1/webhook-endpoints/{id}/rotate-secret` needs `admin` on top of `write`, takes the strict rate limit, answers `Cache-Control: no-store` and refuses `Idempotency-Key` with `400` because the response carries the new `whsec_` secret once. An unknown or another tenant's id answers `404`; a disabled endpoint answers `409 conflict` and is left unchanged.

- The replaced secret is kept encrypted until the overlap ends: `previous_secret_ciphertext` and `previous_secret_key_id` hold the old sealed secret, and `previous_secret_expires_at = now + WEBHOOK_SECRET_ROTATION_OVERLAP_SECONDS` (default `86400`, 24 h; `0` disables the overlap and leaves all three columns `NULL`; maximum `2592000`, 30 days). The three columns are set together or not at all, enforced by database CHECKs. Another rotation during the window replaces the previous secret with the one being replaced then, so only current and immediately previous are ever signed.
- While the attempt time is before `previous_secret_expires_at`, deliveries carry two `v1` values in order: `MuxPay-Signature: t=...,v1=<current HMAC>,v1=<previous HMAC>`. Receivers must accept either while they switch over. At or after the expiry instant only the current secret is sent; an expired previous secret is ignored and never opened (even if its key is no longer available).
- Both secrets are opened on every attempt; a secret that cannot be opened fails the attempt with `the endpoint's signing secret could not be opened` and the delivery retries on the schedule, never sending a signature set it cannot produce in full.
- The rotation is audited as `webhook_endpoint.secret_rotated` with the endpoint id, the actor key, the client IP, the host and `overlapEndsAt`; neither the new nor the previous secret ever appears in the audit trail, logs, list responses or any other response. The list of endpoints does not expose the previous-secret columns.

## Delivery headers

`Content-Type: application/json`, `User-Agent: MuxPay-Webhooks/1`, `MuxPay-Event-Id: evt_…`, `MuxPay-Delivery-Attempt: n`.

## Replay and duplicates

Delivery is at-least-once. Receivers deduplicate by `id` (`evt_…`), stable across retries. The signature timestamp is the *attempt* time, so a captured request replayed later fails the tolerance check; a replay inside the window carries the same `id` and is harmless to an idempotent receiver.

## Verify-before-fulfil

For high-value actions, receivers should confirm via `GET /v1/payments/{id}` (authenticated) instead of trusting only the webhook.

## Endpoint safety (SSRF)

HTTPS required; hostnames resolved at delivery time; connections to loopback, private, link-local, and metadata ranges refused; redirects not followed; 10 s timeout; response body capped (64 KB, ignored); `WEBHOOK_ALLOW_PRIVATE_TARGETS=true` is a dev-only flag and the process warns loudly when set.

The worker's only way to the network is `SafeHttpClient` (`safe-http.ts`). What it does, and the test that pins each point:

- The host name is resolved **at the moment of the attempt**, never at registration. If **any** address in the answer is blocked (`isBlockedAddress`, the same list the registration check uses), nothing is sent: a name that answers with one public and one private address is refused, because the client could be handed either.
- The connection goes to the addresses that were checked, not to a second lookup (no DNS rebinding between the check and the connect). Node tries them in turn, so an IPv6 address that does not connect does not sink a host that works over IPv4. TLS still validates the certificate against the host name.
- `localhost` and names under it are refused without asking the resolver; IP literals (IPv4, IPv6, IPv4-mapped) are checked directly.
- http is refused. A redirect is never followed: the `3xx` is the answer, counts as a failure and is retried on the schedule. A redirect to `169.254.169.254` is therefore never asked for.
- The whole exchange, name lookup included, has a 10 s limit. The answer's body is read only up to 64 KB and thrown away; the connection is closed when the body ends, passes the cap or the 10 s are up, and what was learned from the status line stands in every case.
- A refusal is recorded in the delivery log as a sentence that does not name the address (`the endpoint's address is not allowed (private, loopback or link-local)`), so a tenant cannot use the log to map the network behind a name.
- The process logs the endpoint's *host* and the outcome of each attempt, never the URL path or query, the body, the signature or the secret.
- `WEBHOOK_ALLOW_PRIVATE_TARGETS=true` allows http and private targets and the worker logs a warning at start; the configuration refuses it in production.

## Failure behavior

Retry schedule in ADR-0012. `410` disables the endpoint. After the last failure the delivery is `failed` and visible in the delivery log; the tenant may reconcile through the payments API. A delivery whose endpoint was disabled after the event was queued is not sent: it ends as `failed` with the reason `the endpoint is disabled, so nothing was sent`. The tenant may ask for a manual redelivery of a failed or delivered event through `POST /v1/webhook-deliveries/{id}/redeliver`: it keeps the same event id and stored bytes and is rate limited (W-07, ADR-0012).

## Payload hygiene

Payloads contain identifiers, amounts (strings), chain references, and the tenant's own `externalId`; no secrets, no other tenant's data.
