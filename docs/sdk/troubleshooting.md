# Troubleshooting

Status: **Implemented**. The messages and symptoms you are most likely to meet, with what causes them and what to change. Errors are explained class by class in [errors](errors.md). When you ask for help, give the error's `code`, its `status` and its `requestId`, never the API key or a secret.

## Setting up the client

### `baseUrl must use https; plain http is allowed only for localhost.`

The client refuses to send a key over an unencrypted connection. Use an `https://` URL. For a local API, `http://localhost:3000`, `http://127.0.0.1:3000` and `http://[::1]:3000` are accepted; a local name such as `http://api.test` is not.

### `baseUrl must not contain credentials, a query or a fragment.`

Put only the origin, and a path prefix if your API sits behind one: `https://api.example.com` or `https://example.com/muxpay`. Do not add `/v1`: the SDK adds it, and a path you pass to `http.request` is relative to it.

### `apiKey is required: …`

The key is empty, missing (`process.env.MUXPAY_API_KEY` is `undefined`) or has a space or a control character in it, often a trailing newline from a file. `apiKey.trim()` it when you read it from a file.

### `No fetch is available: pass one in the fetch option.`

The runtime has no global `fetch`. Use Node 24, or pass your own in `fetch`.

### `Cannot find module '@muxpay/sdk/stellar'` or `…/webhooks`

Two causes. The package was not built: run `npm run build:packages` from the repository root. Or the import path is not one of the three entry points (`@muxpay/sdk`, `@muxpay/sdk/webhooks`, `@muxpay/sdk/stellar`): the `exports` map refuses any other path, such as `@muxpay/sdk/dist/...`, with `ERR_PACKAGE_PATH_NOT_EXPORTED`.

### `Cannot find package '@stellar/stellar-sdk'` from the `/stellar` entry point

It is an optional peer dependency. Install `@stellar/stellar-sdk` 17.3.0 or later in your project.

### A warning about running in a browser

The key would be public. Call the API from your server. See [running in a browser](configuration.md#running-in-a-browser).

## Calls that fail

### `AuthenticationError`, status 401, code `unauthorized`

The key is wrong, revoked or expired, or it belongs to another deployment. Check it against `muxpay.apiKeys.list()` from a key that can; a revoked or expired key shows its `status`. A key is shown once at creation: if you lost it, make a new one.

### `PermissionError`, status 403, code `forbidden`

The key lacks a scope. `GET` needs `read`, changes need `write`, and the operator routes need `admin` **as well**. A key with only `admin` cannot read, and one with `read` and `write` cannot register a vault. Look at [the scope each method needs](api-reference.md), and at what your key has:

```ts
console.log((await muxpay.apiKeys.current()).scopes);
```

### `NotFoundError`, status 404, but the record exists

The API gives the same answer for "no such id" and "that id belongs to another tenant", so a tenant can never learn what exists elsewhere. Check that the id came from the same tenant, and the same deployment, as the key.

### `ConflictError`, status 409

It has several meanings; read `error.message`:

- *A customer with this externalId already exists.* Find the existing one ([recipe](recipes.md#find-a-customer-by-your-own-id)).
- *The vault has no mux ids left.* Allocate on another vault.
- *Webhook endpoint is disabled*, *vault disabled*: re-create or re-enable it.
- A correction on the wrong state: the payment is already reversed, or is not `unattributed`.
- *Revoking the key making the request.* Use another admin key.
- The same `Idempotency-Key` is still running on the first request. Wait a moment and read the resource before repeating: the first call may succeed.

### `ValidationError`

Check `error.code`. With `validation_failed` (HTTP 400), `error.problem.errors` lists the fields: `{ path, code, message }`. With another code, it is a domain refusal (HTTP 422):

#### `vault_not_verified`

The vault is not `verified`: its contract is not Wasm code, or the Wasm hash is not on the deployment's allow-list (`MUXPAY_VAULT_WASM_HASHES`), or the address has no contract. It is the operator's to fix. Check `muxpay.vaults.get(id)`: only `status: "verified"` can receive destinations, and only a verified vault is followed by the indexer.

#### `asset_not_supported`

The address is not a Stellar Asset Contract, has no contract at all, cannot be read, or is on another network than the vault. Check `network` and `sacContractId` (it starts with `C`).

#### `idempotency_key_reuse`

You used the same `idempotencyKey` for a different method, path or body. A key names **one** operation: derive it from what the operation is about (`create-customer-order-1042`), not from a counter you reset.

### `RateLimitError`, status 429

The API's limit was hit (by default 120 requests a minute per key, and 10 a minute on the operator routes; the operator may change them). The SDK already waited and retried. If it still arrives, slow down or batch: use a larger `limit` on lists, and do not poll faster than every couple of seconds. `error.retryAfter` says how many seconds to wait.

### `MuxPayConnectionError`

No response came back.

- `timedOut: true`: the API did not answer within `timeoutMs` (10 s by default), on every attempt. Check that the API is up (`curl <baseUrl>/health/live`), then raise `timeoutMs` only if the call is slow by nature.
- `timedOut: false`: the connection failed. Read `error.cause`: `ECONNREFUSED` is a port nobody listens on (is the API running, and is `baseUrl` the right port?); `ENOTFOUND` is a name that does not resolve; a TLS error is a certificate your runtime does not trust.

### `The MuxPay API answered 200 with a body that is not JSON.`

Something answered that is not the API: a proxy, a login page, a CDN's error page. Check `baseUrl`; open it in a browser with `/health/live` added.

### `MuxPayError: path must start with /.`

You passed a path such as `customers` to `http.request`. Write `/customers`.

### `MuxPayError: idempotencyKey must be 1 to 255 visible ASCII characters.`

The key has a space, a newline or a character outside printable ASCII. Use letters, digits and `-_:.`.

### `503`, code `service_unavailable`

The API could not reach what it needs: its database or the Stellar node. It is temporary. If it is on `vaults.register` or `assets.register`, it is the node. Retry shortly.

### A `500`, code `internal_error`

A fault on the API's side. Retry once; if it persists, send the `requestId` to whoever runs the API.

## Payments

### A payment was made and does not show up

Work through it in order:

1. **Which address was paid?** Open the transaction on an explorer. A payment to the vault's plain `C…` address, or to a `W…` of another vault, is not this customer's. Plain `C…` transfers arrive as `unattributed` ([recipe](recipes.md#find-the-payments-nobody-owns)).
2. **Is the asset enabled on the vault?** `muxpay.vaults.get(id)`: the asset must be in `assets` with `enabled: true`. Otherwise the indexer ignores its transfers into that vault ([`enableAsset`](api-reference.md#vaultsenableassetvaultid-asset-options)).
3. **Is the vault `verified`?** Only a verified vault is followed.
4. **Is the indexer running, and how far behind?** `GET /health/ready` reports its lag. A payment normally appears within a few ledgers of the transfer. [Reconciling](recipes.md#reconcile-a-vault) shows `lagLedgers`.
5. **Did the transaction succeed?** A transaction that failed on the chain moved nothing.
6. **Was it before the indexer started reading?** The indexer starts at `INDEXER_START_LEDGER` (or the latest ledger minus a lookback) on its first run; a transfer from before that is not booked, so funds that were in the vault before then show up in a [reconciliation](recipes.md#reconcile-a-vault) as a chain balance the books do not have. See the [indexer architecture](../architecture/indexer-architecture.md).

### The balance does not match what I expect

Read it from the ledger: `muxpay.payments.postings(paymentId)` for each payment shows the journals. A reversal or an adjustment explains most differences. A `reversed` payment is not in the customer's balance, and an `unattributed` one never was.

### `payment.amount` looks wrong by a factor of ten million

Base units. `250000000` of an asset with 7 decimals is 25. See [formatting an amount](recipes.md#show-an-amount-to-a-person).

### `RangeError: The number … cannot be converted to a BigInt` or loss of precision

You converted an amount through a JavaScript `number`. Keep it a string, and use `BigInt(amount)`.

## Webhooks

### `MuxPaySignatureError: no_matching_signature`

By far the most common cause is the body: your framework parsed it and you verified `JSON.stringify(parsed)`. Verify the raw bytes ([the raw body](webhooks.md#the-raw-body)). Next: the secret is of another endpoint, or the old one after a rotation (use the one `rotateSecret` returned), or a proxy rewrote the body (compression, whitespace). Log the length of the body you verify and compare it with the delivery's `Content-Length`; never log the body.

### `MuxPaySignatureError: timestamp_out_of_tolerance`

The signature time is more than 5 minutes from your clock. Either your server's clock is wrong (use NTP), or this is a **replay** of a captured request, or a retry that your queue held for too long: verify when the request arrives, then queue.

### `MuxPaySignatureError: malformed_header`

The header is missing or unreadable. Check the name: Node lowercases it (`request.headers["muxpay-signature"]`), and some proxies strip headers they do not know. Do not pass the whole headers object.

### `MuxPaySignatureError: raw_body_required`

You passed an object. Pass the string or the `Buffer`.

### `MuxPayWebhookEventError: Unknown webhook event type`

The signature was right and the type is new to this SDK version. Update the SDK, or answer `2xx` for types you do not handle: a `400` makes MuxPay retry for two days.

### No deliveries arrive

1. **Is the endpoint `active`, and subscribed to the type?** `muxpay.webhookEndpoints.list()`. An endpoint gets events that happen **after** it is created, never earlier ones.
2. **Is the URL allowed?** It must be `https` and public. A local receiver needs `WEBHOOK_ALLOW_PRIVATE_TARGETS=true` on the API, in development only.
3. **Is the worker running?** Deliveries are sent by a worker, not by the API process.
4. **What does the delivery log say?** `GET /v1/webhook-deliveries?endpointId=…` ([recipe](recipes.md#read-the-delivery-log-and-redeliver)): the status your endpoint answered, how long it took and why it failed.
5. **Did you answer `410`?** It disables the endpoint.

### The same event arrives twice

Expected: delivery is at least once. Deduplicate on the event `id` ([running a receiver safely](webhooks.md#running-a-receiver-safely)).

## Sender helper

### `SacTransferError: invalid_destination`

The destination is not a `W…` muxed contract address. A plain vault `C…` address is refused on purpose, because a transfer to it carries no customer; use the customer's `wAddress`.

### `SacTransferError: invalid_amount`

A `number` was passed, or the amount is zero, negative or has a decimal point. Pass a `bigint` or a string of digits in base units.

### The transaction was built but the network refuses it

Look at the `sendTransaction` result: `ERROR` carries an `errorResult`. The usual causes are a payer account without the asset or without XLM for the fee, a sequence number that is out of date (read it again with `getAccount` right before building), a transaction that expired (`timeoutSeconds`) and the wrong network passphrase.

### Which `@stellar/stellar-sdk` version?

17.3.0 or later. In the R-04 measurements 17.2.1 and 16.4.1 could not pay a `W…` address, because their `Address` rejects it.

## FAQ

**Can I use the SDK in a browser?** The root entry point loads, but the key would be public. Do not.

**Does it work with CommonJS?** Yes: `require("@muxpay/sdk")` works, with declarations.

**Is there a way to cancel a call?** Not yet; there is no per-call `AbortSignal`. Stop waiting for it.

**Can I change the timeout for one call?** Not yet; `timeoutMs` is set for the client. Make a second client with another timeout for slow routes (reconciliation talks to the Stellar node).

**Can I log requests?** Yes, wrap `fetch` ([custom `fetch`](configuration.md#custom-fetch)). Do not log the `Authorization` header.

**Where do I find a route that has no method?** [Recipes](recipes.md) shows the ones that exist; the full list is the [OpenAPI snapshot](../api/openapi.json).

**Is it published to npm?** Yes: `npm install @muxpay/sdk` ([install and requirements](README.md#install-and-requirements)). It is testnet only.

**Is the SDK audited, or ready for mainnet?** No. It is a hackathon MVP for Stellar testnet, and it has not been audited.
