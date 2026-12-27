# @muxpay/sdk

Status: **Implemented** for the MVP (K-01 package scaffold and typed errors, K-02 client core, K-03 typed resources, K-04 payments and balances, K-05 contract tests, K-06 quickstart and webhook verification, K-07 sender helper). Start with the [quickstart](../../docs/sdk/quickstart.md); the full documentation (configuration, every method, errors, webhooks, recipes, examples, troubleshooting) is in [`docs/sdk`](../../docs/sdk/README.md).

TypeScript client SDK with typed errors, retries, idempotency keys and webhook verification. See [SDK architecture](../../docs/architecture/sdk-architecture.md).

## Package

- Dual build: `npm run build -w @muxpay/sdk` writes ES modules to `dist/esm` and CommonJS to `dist/cjs` (marked `"type": "commonjs"`), each with `.d.ts`. The `exports` map serves `import` and `require` from the right one.
- **No runtime dependencies** at the root (ADR-0009): only the platform's `fetch` and `crypto`. The API and webhook types are re-exported from `@muxpay/shared` as types only and erased at build time. `@muxpay/shared` is a dev dependency: the package is consumed from the workspace until it is published (Q-02), when the declarations will be bundled.
- The optional `@muxpay/sdk/stellar` subpath is the only part that imports `@stellar/stellar-sdk`. It is an optional peer dependency (`>=17.3.0`), so consumers that only use the API client need neither install nor load it.
- Samples: `examples/esm.mjs`, `examples/cjs.cjs`, `examples/stellar.mjs` and `examples/stellar.cjs` import the built package by name; `examples/quickstart.mjs`, `examples/webhook-receiver.mjs` and `examples/webhook-test-delivery.mjs` are the programs of the [quickstart](../../docs/sdk/quickstart.md). `src/package.test.ts` runs all of them.

## Client

```ts
import { MuxPay } from "@muxpay/sdk";

const muxpay = new MuxPay({ apiKey: process.env.MUXPAY_API_KEY!, baseUrl: "https://api.example.com" });
const customers = await muxpay.http.request({ method: "GET", path: "/customers", query: { limit: 20 } });
```

| Option | Default | Meaning |
|---|---|---|
| `apiKey` | required | Sent as `Authorization: Bearer`. Kept in a private field, never in an error message. |
| `baseUrl` | required | No default host. `https` only, except `http://localhost`, `127.0.0.1` and `[::1]`. No credentials, query or fragment. |
| `timeoutMs` | 10 000 | Per attempt, 1 to 600 000. A timeout is a `MuxPayConnectionError` with `timedOut: true`. |
| `maxRetries` | 2 | 0 to 10 retries after the first attempt. |
| `fetch` | global `fetch` | Replace it for tests or a custom agent. |
| `dangerouslyAllowBrowser` | false | Silences the warning shown when the client runs in a browser, where the key is public. |

- **Retries:** network errors, timeouts, `429` and `5xx`, never another `4xx`.
  - The wait is exponential with jitter: between half and all of 500 ms × 2^retry, capped at 8 s.
  - When the server sends `Retry-After` (seconds or an HTTP date), that wait is used instead. Past 60 s the error goes back to the caller (`RateLimitError.retryAfter`).
- **Idempotency:** `POST`, `PATCH`, `PUT` and `DELETE` send an `Idempotency-Key`. It is generated (UUID) unless the call passes `idempotencyKey` (1 to 255 visible ASCII characters). The same key and the same `X-Request-Id` go on every retry of one call, so the API can recognise the retry.
  - `idempotencyKey: false` sends no key, for routes that refuse the header (`POST /webhook-endpoints`, whose response carries a secret shown only once). Such a call is retried only after a `429`, never after a network error, a timeout or a `5xx`: the first attempt may have run, and repeating it could create two endpoints.
  - If an attempt times out while the server is still working on it, the retry with the same key can get a `409` (`ConflictError`) although the first attempt may still succeed. Pass your own `idempotencyKey` when you need to repeat the call later and read that result.
- **Responses:** JSON is parsed and returned; `204` or an empty body gives `undefined`.

## Errors

```
MuxPayError
├── MuxPayApiError            status, code, requestId, problem (RFC 9457 body)
│   ├── AuthenticationError 401   PermissionError 403   NotFoundError 404   ConflictError 409
│   ├── ValidationError (code validation_failed, any status)   RateLimitError 429 with retryAfter
├── MuxPayConnectionError     no response: network failure or timeout (timedOut)
└── MuxPaySignatureError      webhook verification failure, with a stable code
```

`apiErrorFor({ status, problem, requestId, retryAfter })` returns the most specific class. `code` is one of the API's stable codes (`API_ERROR_CODES` in `@muxpay/shared`); without a problem body it is derived from the status as the API does. Switch on `code`, never on the message.

## Resources

```ts
import { MuxPay } from "@muxpay/sdk";

const muxpay = new MuxPay({ apiKey: process.env.MUXPAY_API_KEY!, baseUrl: "https://api.example.com" });

const customer = await muxpay.customers.create({ externalId: "acme", name: "Acme" });
const asset = await muxpay.assets.register({ network: "testnet", sacContractId });
const vault = await muxpay.vaults.register({ network: "testnet", contractId });
await muxpay.vaults.enableAsset(vault.id, { assetId: asset.id });
const destination = await muxpay.destinations.create({ customerId: customer.id, vaultId: vault.id });
console.log(destination.wAddress); // W...

const endpoint = await muxpay.webhookEndpoints.create({
  url: "https://receiver.example.com/hooks",
  events: ["payment.confirmed"],
});

// Lists lazily across pages. Only one page is held in memory; iteration stops when nextCursor is null.
for await (const payment of muxpay.payments.list({ customerId, status: "confirmed", limit: 50 })) {
  console.log(payment.id, payment.amount, payment.txHash);
}

const payment = await muxpay.payments.get(paymentId);
const balances = await muxpay.customers.balances(customerId);
```

- `customers`: `create`, `list` (cursor-paginated), `get`, `update`, `balances`.
- `assets`: `register`, `list` (cursor-paginated).
- `vaults`: `register`, `list` (cursor-paginated), `get`, `enableAsset` (input object or asset id).
- `destinations`: `create` returning `wAddress`, `list` (cursor-paginated; `customerId` and `vaultId` filters), `get`.
- `webhookEndpoints`: `create` (returns the signing secret once and sends no `Idempotency-Key`, because the route refuses it), `list`, `disable`.
- Paginated `list` methods return an async iterable; `.page()` reads one `{ data, nextCursor }` page. Amounts and mux ids are strings; a ledger is a number.
- Mutating methods accept an optional `{ idempotencyKey }` except `webhookEndpoints.create`.
- `payments.list(filters?)` returns an async iterable. Filters `customerId`, `status`, `assetId`, `vaultId`, `from`, `to`, `limit` and `cursor` map to the same query parameters as `GET /v1/payments`; filters are sent on every page. `.page(options?)` reads a single page (`{ data, nextCursor }`) and accepts `limit` or `cursor` overrides.
- `payments.get(id)` reads one payment with its chain evidence (`txHash`, `ledger`, `eventId`).
- `apiKeys`: `current()`, and with an `admin` key `list()`, `create({ scopes, expiresInDays? })` (the key comes once; no idempotency key is sent) and `revoke(id)`. `webhookEndpoints.rotateSecret(id)` returns the new signing secret once.
- `payments.postings(id)` reads the ledger journals that book the payment (its own, then a reversal's or an adjustment's), each posting with its account and a signed amount (positive debits, negative credits; every journal adds up to zero).
- `customers.balances(customerId)` reads attributed balances per asset from the ledger; amounts are decimal strings.

## Webhook verification (`@muxpay/sdk/webhooks`)

```ts
import { verifyWebhook, MuxPaySignatureError } from "@muxpay/sdk/webhooks";

const event = verifyWebhook(rawBody, request.headers["muxpay-signature"], endpointSecret); // throws on a bad signature
if (event.type === "payment.confirmed") event.data.amount; // typed by `type`
```

- `rawBody` is the request body exactly as received, a string or bytes. A parsed object cannot be verified (`raw_body_required`).
- The header is `MuxPay-Signature: t=<unix>,v1=<hmac>`, with one `v1` per secret while the endpoint rotates one: pass either secret and it verifies. The timestamp must be within 300 seconds of now (`toleranceSeconds`, `now` for tests); signatures are compared in constant time.
- Errors: `MuxPaySignatureError` with `code` `raw_body_required`, `invalid_secret`, `malformed_header`, `timestamp_out_of_tolerance` or `no_matching_signature`; `MuxPayWebhookEventError` when the signature is good but the body is not an event of the catalog (`payment.confirmed`, `payment.unattributed`, `payment.reversed`, `reconciliation.mismatch`). Neither message holds the body, the secret or a signature.
- It is a separate subpath because it needs `node:crypto`, so the root stays loadable in a browser; it has no dependency. It checks the event's envelope (`id`, `type`, `data`), not every field of `data`. The tests sign with `@muxpay/shared`'s signer, which the API uses, to prove both sides agree.

## Contract with the API

The SDK's types come from the schemas of `@muxpay/shared`, which the API's responses are built from, and `docs/api/openapi.json` is generated from the same code. `npm run test:contract` (CI job `sdk-contract`, K-05) runs this SDK against the real HTTP application on a test database and checks every response it returns against that document and against the shared schemas, field by field: a field renamed, dropped, added or retyped in the API fails the job, as does a spec that was not regenerated. It also covers pagination across pages, filters, the typed errors (`NotFoundError`, `AuthenticationError`, `PermissionError`, `ValidationError`, `ConflictError`), idempotent replays and tenant isolation. The SDK has no method yet for the correction, adjustment and reconciliation routes (`reverse`, `assign`, `adjustments`, `reconciliations`); they are not part of its contract.

## Sender helper (`@muxpay/sdk/stellar`)

Builds an unsigned Stellar transaction with one SAC `transfer` operation to a `W...` muxed contract address, wrapping `TransactionBuilder.addSacTransferOperation` (VF-12). It **never signs and never receives or stores a secret key**: the caller signs the returned transaction (or XDR) with its own key and submits it.

```ts
import { Asset, Networks } from "@stellar/stellar-sdk";
import { buildSacTransfer } from "@muxpay/sdk/stellar";

const { transaction, xdr } = buildSacTransfer({
  source: payer.publicKey(),            // G... public account, never S...
  sequence: account.sequenceNumber(),   // current sequence from RPC getAccount
  destination: "WD2Z...F55Y",           // W... muxed contract address
  asset: new Asset("MUXUSD", issuer),   // any SAC asset, or Asset.native()
  amount: 25_0000000n,                  // bigint or decimal string, in base units
  networkPassphrase: Networks.TESTNET,  // required; there is no default
});

transaction.sign(payerKeypair);         // the caller's own signing step, outside the helper
const result = await server.sendTransaction(transaction);
```

- Returns `{ transaction, xdr }`, both unsigned and with no signatures. `xdr` is the same transaction in base64 XDR; decode it with `TransactionBuilder.fromXDR(xdr, networkPassphrase)` to sign there instead.
- Validated before building: `source` is a `G...` public key (a secret `S...` key or a muxed `M...` account is refused); `destination` is a valid `W...` address; `amount` is a positive integer up to 2^63 - 1 as a `bigint` or decimal string, never a JavaScript `number`; `sequence` is a non-negative integer string up to 2^63 - 1; `networkPassphrase` is non-empty; `fee` is a positive integer string up to 2^32 - 1 (`BASE_FEE` by default); `timeoutSeconds` is a positive integer (`120` by default); `sorobanFees` optionally overrides the resource limits and fee of `addSacTransferOperation`.
- Refusals throw `SacTransferError`, a `MuxPayError` with a stable `code`: `invalid_input`, `invalid_source_account`, `invalid_sequence`, `invalid_destination`, `invalid_asset`, `invalid_amount`, `invalid_network_passphrase`, `invalid_fee`, `invalid_timeout` or `invalid_transaction`. Messages never repeat the rejected input.
- The default fee is `BASE_FEE` plus the Soroban resource fee (5,000,100 stroops with the SDK defaults); the transaction's `maxTime` is now plus the timeout.
- Testnet acceptance test: `src/stellar/sac-transfer.testnet.test.ts` is tagged `testnet`, skipped by `npm test`. It builds an unsigned transaction, has the caller sign it, submits it to testnet and waits for `SUCCESS`. Run `npm run test:testnet` with `MUXPAY_TESTNET_PAYER_SECRET` set to a funded testnet account secret (never commit it); `MUXPAY_TESTNET_RPC_URL` defaults to `https://soroban-testnet.stellar.org`.
- Samples `examples/stellar.mjs` and `examples/stellar.cjs` use public addresses only and generate no keys.

Related issues: K-01..K-07
