# Webhook Security

## Signing

```
MuxPay-Signature: t=1766000000,v1=5257a869…   (hex)
signed payload  = "<t>.<raw request body>"
v1              = HMAC-SHA256(endpointSecret, signed payload)
```

- `endpointSecret` is generated per endpoint (32 random bytes, `whsec_…`), shown once, stored encrypted.
- Receivers **must** use the raw body bytes, compare in constant time, and reject if `|now − t| > 300 s`.
- During rotation the header may carry two `v1` values; accept either.
- Reference verifier: `muxpay.webhooks.verify()` (SDK). Test vectors are published so any language can reimplement.

## Delivery headers

`Content-Type: application/json`, `User-Agent: MuxPay-Webhooks/1`, `MuxPay-Event-Id: evt_…`, `MuxPay-Delivery-Attempt: n`.

## Replay and duplicates

Delivery is at-least-once. Receivers deduplicate by `id` (`evt_…`), stable across retries. The signature timestamp is the *attempt* time, so a captured request replayed later fails the tolerance check; a replay inside the window carries the same `id` and is harmless to an idempotent receiver.

## Verify-before-fulfil

For high-value actions, receivers should confirm via `GET /v1/payments/{id}` (authenticated) instead of trusting only the webhook.

## Endpoint safety (SSRF)

HTTPS required; hostnames resolved at delivery time; connections to loopback, private, link-local, and metadata ranges refused; redirects not followed; 10 s timeout; response body capped (64 KB, ignored); `WEBHOOK_ALLOW_PRIVATE_TARGETS=true` is a dev-only flag and the process warns loudly when set.

## Failure behavior

Retry schedule in ADR-0012. `410` disables the endpoint. After the last failure the delivery is `failed` and visible in the delivery log; the tenant may reconcile through the payments API.

## Payload hygiene

Payloads contain identifiers, amounts (strings), chain references, and the tenant's own `externalId`; no secrets, no other tenant's data.
