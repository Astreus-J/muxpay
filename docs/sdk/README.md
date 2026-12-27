# MuxPay SDK

Status: **Implemented** (K-01 to K-07). The SDK is published to npm as `@muxpay/sdk` (testnet only, not audited). This is the reference for `@muxpay/sdk`: what it has, how each call behaves and what it throws. To run something first, go to the [quickstart](quickstart.md).

`@muxpay/sdk` is a TypeScript client for the [MuxPay API](../api/README.md), plus two helpers that need no API: one that verifies a webhook, and one that builds an unsigned Stellar transfer to a `W…` address. It has **no runtime dependencies** (ADR-0009): only the platform's `fetch` and `crypto`.

```ts
import { MuxPay } from "@muxpay/sdk";

const muxpay = new MuxPay({ baseUrl: "https://api.example.com", apiKey: process.env.MUXPAY_API_KEY! });

const customer = await muxpay.customers.create({ externalId: "acme", name: "Acme" });
const destination = await muxpay.destinations.create({ customerId: customer.id, vaultId });
console.log(destination.wAddress); // W…: the address this customer pays

for await (const payment of muxpay.payments.list({ customerId: customer.id })) {
  console.log(payment.status, payment.amount, payment.txHash);
}
```

## Contents

| Page | What is in it |
|---|---|
| [Quickstart](quickstart.md) | From a fresh checkout to a customer, its balances and a verified webhook, with commands to copy |
| [Configuration](configuration.md) | The client's options, timeouts, retries, idempotency keys, a custom `fetch`, the browser warning |
| [API reference](api-reference.md) | Every resource and method: signature, parameters, result, HTTP route, scope and the errors it can raise |
| [Errors](errors.md) | The error classes, the stable `code` values, which failures are retried and how to handle each |
| [Webhooks](webhooks.md) | Verifying a delivery, the event catalog with sample payloads, receivers for Node and common frameworks, secret rotation |
| [Sender helper](stellar.md) | `buildSacTransfer`: pay a `W…` address from a program, with the signing and submission steps around it |
| [Recipes](recipes.md) | Short answers to common tasks: onboard a customer, read balances, handle unattributed payments, reverse, reconcile, test your code |
| [Examples](examples.md) | Four whole programs: a checkout with a webhook, a payer script, a nightly reconciliation, a CSV statement |
| [Troubleshooting](troubleshooting.md) | The messages you will meet and what to change, and a short FAQ |
| [Contributing](contributing.md) | Build, test and extend the SDK, and the rules it keeps |

## What the client does for you

| Behaviour | Detail |
|---|---|
| Authentication | `Authorization: Bearer <key>` on every call; the key is kept in a private field and is never in an error |
| Request id | An `X-Request-Id` per call, the same on every retry; the API's own id is on `error.requestId` |
| Timeouts | `timeoutMs` per attempt (10 s by default) |
| Retries | Network errors, timeouts, `429` and `5xx`, with exponential backoff and jitter; `Retry-After` honoured; never a `4xx` other than `429` |
| Idempotency | A generated `Idempotency-Key` on every call that changes something, reused on each retry; your own key if you pass one |
| Pagination | Lazy async iterators over cursor pages |
| Typed errors | One class per kind of failure, with a stable `code` |
| Typed data | Every request and response has a TypeScript type |
| Webhook verification | Signature, replay window, constant-time comparison and a typed event, in one call |
| Safe sending | An unsigned Stellar transfer to a `W…` address; the SDK never signs and never sees a secret key |

Details of each are in [configuration](configuration.md).

## Install and requirements

```bash
npm install @muxpay/sdk
```

It needs **Node 24** (the version it is tested on) or another runtime with a global `fetch` and the Web Crypto `randomUUID`. TypeScript declarations ship with it, for both `import` and `require`. The `@muxpay/sdk/stellar` entry point also needs the optional peer dependency `@stellar/stellar-sdk` 17.3.0 or later (`npm install @stellar/stellar-sdk`); nothing else does.

To work on the SDK itself, use the repository's workspace instead. From the repository root:

```bash
npm ci
npm run build:packages
```

Then depend on it from another workspace package (`"@muxpay/sdk": "*"`) and import it by name.

## Three entry points

| Import | What it holds | Notes |
|---|---|---|
| `@muxpay/sdk` | `MuxPay` (the client), the error classes, the types of every request and response | Loads in a browser, but see the [browser warning](configuration.md#running-in-a-browser) |
| `@muxpay/sdk/webhooks` | `verifyWebhook`, `verifyWebhookSignature`, the event types and constants | Uses `node:crypto`, so it is for servers. It is a separate entry point so that the root stays loadable in a browser |
| `@muxpay/sdk/stellar` | `buildSacTransfer`, `SacTransferError` | Needs `@stellar/stellar-sdk` 17.3.0 or later, an **optional** peer dependency: install it only if you use this entry point |

All three work from ES modules (`import`) and CommonJS (`require`).

## The model in five lines

- A **customer** is someone you collect from. `externalId` is your own id for them.
- A **vault** is the Soroban contract that receives the money, and an **asset** is a Stellar Asset Contract (SAC) the vault accepts. Both are registered once by an operator.
- A **destination** gives one customer one address on one vault: a `W…` address, which is the vault plus a mux id. Anyone who can pay a `W…` address pays that customer.
- A **payment** is a transfer the indexer read from the chain. It is `confirmed` (it reached a destination, so it belongs to a customer), `unattributed` (it reached the vault with no known destination) or `reversed` (an administrator took it back out of the books).
- A **webhook endpoint** is a URL of yours that MuxPay calls when a payment is booked. Each call is signed; you verify it with `verifyWebhook`.

The [product vision](../product/vision.md) and the [architecture overview](../architecture/overview.md) explain why.

## Conventions you will see everywhere

- **Amounts are strings of base units**, never numbers. `"250000000"` of an asset with 7 decimals is 25 units. A JavaScript `number` cannot hold every amount a Stellar asset can have, so the API and the SDK never use one. Use `BigInt` to add or compare them; see [formatting an amount](recipes.md#show-an-amount-to-a-person).
- **Ids are UUIDs**, except `muxId` (a string of digits that does not fit a JavaScript number) and ledger numbers on a vault (`registeredFromLedger`, a string; ledgers are 64-bit). A payment's `ledger` is a plain number.
- **Times are ISO 8601 strings** in UTC.
- **Lists are lazy async iterables**: `for await` walks every page and holds one page in memory. `.page()` reads exactly one. See [pagination](api-reference.md#pagination).
- **Every mutating call carries an `Idempotency-Key`**, generated for you, so a retried call cannot run twice. See [idempotency](configuration.md#idempotency).
- **Failures are typed**: catch `MuxPayError` for anything the SDK raises, and switch on `error.code`, never on the message. See [errors](errors.md).

## API keys and scopes

The client sends one API key as `Authorization: Bearer`. The key's scopes decide what it may call:

| Scope | Lets the key |
|---|---|
| `read` | Every `GET` |
| `write` | Every `POST`, `PATCH`, `PUT` and `DELETE` on your tenant's resources |
| `admin` | The operator routes: register assets and vaults, manage webhook endpoints and API keys, correct the books. It comes **on top of** `read` or `write`; scopes do not imply each other |

Give a service the smallest set it needs. A dashboard that only shows data wants a `read` key; a receiver that never calls the API wants none. [`apiKeys.current()`](api-reference.md#apikeys) tells a client what its own key may do. The API reference marks the scope each method needs.

## What the SDK does not cover

The API has routes that have no method yet: the vault balance report, payment reversal and assignment, adjustments, reconciliation runs and the webhook delivery log. They are reachable through the same client with `muxpay.http.request(...)`, which keeps the authentication, retries and typed errors. [Recipes](recipes.md) shows each one. The `docs/api/openapi.json` snapshot is the authoritative list of routes.

The SDK is also **not** a wallet and holds no keys. The sender helper returns an unsigned transaction; the payer signs it.

## Stability

The SDK follows the API's major version (`v1`). Within it, responses and webhook events only gain fields, so ignore fields you do not know. The package is `0.x` and unpublished: until the first release, names can still change, and the [changelog](../../CHANGELOG.md) lists what did. The design is in [SDK architecture](../architecture/sdk-architecture.md).

## Checked

The behaviour on these pages is the behaviour of `packages/sdk` at the commit this page was written against. The unit tests mock `fetch`; the contract tests (`npm run test:contract`) run the SDK against a real API; the sender helper also has a testnet test, which pays one stroop to a `W…` address and needs a funded testnet account of your own (`npm run test:testnet`). The TypeScript samples on these pages were compiled against the built package, and the error and retry behaviour they describe was run against a stand-in API. The Express, Fastify and Next.js receivers were not run: they follow each framework's documented way of reading the raw body.
