# SDK Architecture

Package: `@muxpay/sdk` in `packages/sdk`. Status: design, implemented in `packages/sdk` (reference: [docs/sdk](../sdk/README.md)). Published to npm as `@muxpay/sdk` since 0.1.2; the name `muxpay` was free on npm, and the question of keeping the name stays open (Q-02).

## Goals

Small surface, typed, promise-based, safe by default (retries only where idempotent), usable from Node ≥ 22 and modern runtimes with `fetch`.

## Shape

```ts
const muxpay = new MuxPay({
  apiKey: process.env.MUXPAY_API_KEY!,
  baseUrl: 'https://api.example.com',     // required in MVP; no default host
  timeoutMs: 10_000,
  maxRetries: 2,
});

const customer = await muxpay.customers.create({ externalId: 'acme' });
const dest = await muxpay.destinations.create({ customerId: customer.id, vaultId });
console.log(dest.wAddress);                // W…

for await (const p of muxpay.payments.list({ customerId: customer.id })) {
  console.log(p.id, p.amount, p.txHash);
}

const event = verifyWebhook(rawBody, headers['muxpay-signature'], endpointSecret); // import { verifyWebhook } from '@muxpay/sdk/webhooks'
```

## Resources (MVP)

`customers`, `vaults`, `assets`, `destinations`, `payments`, `webhookEndpoints`, `verifyWebhook` (a pure function on the `@muxpay/sdk/webhooks` subpath, no network; a subpath because it needs `node:crypto` and the root stays browser-safe), `reconciliation` (P1).

Each method: typed input and output from `@muxpay/shared` Zod types; `list` returns an async iterable with a `.page()` escape hatch.

## Errors

```
MuxPayError
├── MuxPayApiError        status, code, requestId, problem (RFC 9457 body)
│   ├── AuthenticationError (401)   PermissionError (403)   NotFoundError (404)
│   ├── ValidationError (code validation_failed, sent as 400)   RateLimitError (429, retryAfter)    ConflictError (409)
├── MuxPayConnectionError network failure or timeout
└── MuxPaySignatureError  webhook verification failure
```

`code` values are the same stable strings as the API (`API_ERROR_CODES` in `packages/shared`; a test in `apps/api` keeps the API's list equal to it). `apiErrorFor` picks the class from the status, except that `validation_failed` is always a `ValidationError`.

## Retry and idempotency

- Retries: network errors, `429`, `5xx`, with exponential backoff and jitter, honoring `Retry-After`.
- Mutating calls send a generated `Idempotency-Key` (UUID) **reused across retries** of the same call; callers may pass their own.
- A call can opt out with `idempotencyKey: false`, for routes that refuse the header (`POST /v1/webhook-endpoints`). A mutating call without a key is retried only on `429`, never after a network error, a timeout or a `5xx`.
- No retry on `4xx` other than `429`.

## Webhook verification

Header: `MuxPay-Signature: t=<unix>,v1=<hex hmac-sha256>` over `"<t>.<rawBody>"`. `verify()` checks timestamp tolerance (default 300 s), constant-time compares all `v1` values, parses the body with the Zod event schema and returns a typed event. It requires the **raw** body and says so in its error message. See [webhook-security](../security/webhook-security.md).

## Sender helper (subpath `@muxpay/sdk/stellar`)

A thin, optional wrapper over `@stellar/stellar-sdk` ≥ 17.3.0 (optional peer dependency) that builds an unsigned SAC `transfer` transaction to a `W…` address (`TransactionBuilder.addSacTransferOperation`, VF-12). It **never signs and never holds keys**; the caller signs. This addresses TR-01 by making it easy for programmatic payers to pay a destination.

`buildSacTransfer(input)` returns `{ transaction, xdr }`, both unsigned. It validates the `G…` source (secret keys and muxed accounts are refused), the `W…` destination, a positive integer amount as `bigint` or decimal string (never a JavaScript `number`), the sequence, the required network passphrase, and optional fee, timeout and Soroban fees. Refusals throw `SacTransferError`, a `MuxPayError` with a stable `code`, and messages never echo the rejected input. Details and usage: [sender helper](../sdk/stellar.md).

## Packaging

- Source: TypeScript strict. Build: `tsc` (or `tsup`) to dual **ESM + CJS** with `exports` map and `.d.ts`.
- Runtime dependencies: none beyond platform `fetch` and `crypto` at the root; the `./stellar` subpath declares only the optional `@stellar/stellar-sdk` peer. Types come from `@muxpay/shared`, bundled in the SDK build so the SDK is self-contained.
- Versioning: SemVer, in lockstep with the API major (`v1`). Unreleased during the hackathon; consumed from the workspace.
- Docs: README quickstart, per-resource examples in `packages/sdk/examples`, generated API reference later.

## Testing

Unit tests with a mocked `fetch` (retry, idempotency key reuse, error mapping, signature verification vectors). Contract tests run the SDK against a locally started API in CI (K-05). Signature test vectors are shared with the API's signer tests so both sides agree.

## Non-goals (MVP)

Browser use with secret API keys (the SDK warns when it detects a browser), generated multi-language SDKs, automatic pagination of every list by default, wallet integration.
