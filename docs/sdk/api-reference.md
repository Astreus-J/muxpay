# API reference

Status: **Implemented** (K-03, K-04). Every resource and method of `@muxpay/sdk`. Each method names the HTTP route it calls, the [scope](README.md#api-keys-and-scopes) the key needs and the errors worth handling. Failures not listed here (`401`, `403`, `429`, `5xx`, a connection failure) can happen on any call; see [errors](errors.md). The route-level contract is the [API reference](../api/README.md) and its [OpenAPI snapshot](../api/openapi.json).

```ts
import { MuxPay } from "@muxpay/sdk";

const muxpay = new MuxPay({ baseUrl: "https://api.example.com", apiKey: process.env.MUXPAY_API_KEY! });
```

| Property | Resource | Methods |
|---|---|---|
| `muxpay.customers` | [Customers](#customers) | `create`, `list`, `get`, `update`, `balances` |
| `muxpay.destinations` | [Destinations](#destinations) | `create`, `list`, `get` |
| `muxpay.payments` | [Payments](#payments) | `list`, `get`, `postings` |
| `muxpay.vaults` | [Vaults](#vaults) | `register`, `list`, `get`, `enableAsset` |
| `muxpay.assets` | [Assets](#assets) | `register`, `list` |
| `muxpay.webhookEndpoints` | [Webhook endpoints](#webhook-endpoints) | `create`, `list`, `rotateSecret`, `disable` |
| `muxpay.apiKeys` | [API keys](#apikeys) | `current`, `list`, `create`, `revoke` |
| `muxpay.http` | [The HTTP layer](configuration.md#the-raw-http-layer) | `request` |

## Pagination

Five lists are paginated: customers, destinations, payments, vaults and assets. Each `list()` returns a `Paginated<Item>`, which is both an async iterable and an object with a `page()` method.

```ts
// Every item, across every page. One page is held in memory at a time; the next is fetched when you need it.
for await (const payment of muxpay.payments.list({ status: "confirmed", limit: 100 })) {
  handle(payment);
}

// Exactly one page.
const first = await muxpay.payments.list({ limit: 25 }).page();
console.log(first.data.length, first.nextCursor); // nextCursor is null on the last page

// The page after it.
if (first.nextCursor !== null) {
  const second = await muxpay.payments.list({ limit: 25 }).page({ cursor: first.nextCursor });
}
```

| Option | Meaning |
|---|---|
| `limit` | Page size, 1 to 100. The API's default is 20. Fewer, larger pages mean fewer calls |
| `cursor` | An opaque cursor from a previous page's `nextCursor`. Start iterating from there instead of from the beginning |

- Lists come **oldest first** (by id, which is creation order). A new item created while you iterate appears at the end, so the loop sees it if it has not finished.
- The cursor is opaque. Store it if you want to resume later, but never build one.
- Filters are sent with every page request, so they hold across the whole iteration.
- `page(options)` overrides the `limit` or `cursor` that `list()` was given.
- Iterating twice sends the requests twice: a `Paginated` is a recipe, not a cache. Collect into an array if you need the items again:

  ```ts
  const all = [];
  for await (const customer of muxpay.customers.list({ limit: 100 })) all.push(customer);
  ```

`webhookEndpoints.list()` and `apiKeys.list()` return **one object** with a `data` array and no cursor; there are few of them.

## Customers

A customer is someone you collect from.

```ts
interface Customer {
  id: string; // UUID
  externalId: string | null; // your own id; unique per tenant
  name: string | null;
  metadata: Record<string, unknown>; // free-form JSON object
  createdAt: string; // ISO 8601
}
```

### `customers.create(input, options?)`

`POST /customers`, scope `write`. Returns the new `Customer`.

| Input | Type | Notes |
|---|---|---|
| `externalId` | `string?` | 1 to 255 characters. **Unique** among your customers |
| `name` | `string?` | 1 to 255 characters |
| `metadata` | `object?` | Any JSON object |

Strings must not contain a NUL character (`U+0000`). Every field is optional, but a customer you cannot identify later is of little use: set `externalId`.

Errors: `ConflictError` (`conflict`) when `externalId` is already used; `ValidationError` (`validation_failed`) for a bad field, with the fields in `error.problem.errors`.

```ts
const customer = await muxpay.customers.create({
  externalId: "acct_1042",
  name: "Acme Ltd",
  metadata: { plan: "pro" },
});
```

### `customers.list(params?)`

`GET /customers`, scope `read`. A [`Paginated<Customer>`](#pagination); `params` is `{ limit?, cursor? }`.

### `customers.get(id)`

`GET /customers/{id}`, scope `read`. Returns the `Customer`. `NotFoundError` for an unknown id or another tenant's. To find a customer by your own id, use [this recipe](recipes.md#find-a-customer-by-your-own-id): the API has no `externalId` filter yet.

### `customers.update(id, input, options?)`

`PATCH /customers/{id}`, scope `write`. Returns the updated `Customer`. It changes only the fields you name. `null` clears `externalId` or `name`. `metadata` is **replaced as a whole**, not merged: read it, change it, send it all back. At least one field is required.

Errors: `NotFoundError`; `ConflictError` when the new `externalId` is taken; `ValidationError`.

### `customers.balances(customerId)`

`GET /customers/{id}/balances`, scope `read`. What the customer holds per asset, read from the ledger postings (not recomputed from payments).

```ts
interface Balances {
  customerId: string;
  balances: { assetId: string; amount: string }[]; // one entry per asset the customer was credited in
}
```

A customer with no payments has an empty `balances`. A reversed payment is taken out of the balance. Unattributed payments belong to no customer and are not here. `NotFoundError` for an unknown customer.

## Destinations

A destination is the `W…` address a customer pays: one customer on one vault, with its own mux id.

```ts
interface Destination {
  id: string;
  customerId: string;
  vaultId: string;
  muxId: string; // 1 to 2^64 - 1, as a string
  wAddress: string; // the W… address a payer sends to
  label: string | null; // your note, for example an invoice number; never on the chain
  createdAt: string;
}
```

### `destinations.create(input, options?)`

`POST /destinations`, scope `write`. Allocates the next mux id on the vault and returns the `Destination`, with its `wAddress`.

| Input | Type | Notes |
|---|---|---|
| `customerId` | `string` | Required |
| `vaultId` | `string` | Required. The vault must be `verified` |
| `label` | `string?` | 1 to 255 characters |

Errors: `NotFoundError` when the customer or the vault is not yours; `ValidationError` with `code: "vault_not_verified"` when the vault is not verified (the indexer would not see payments to it); `ConflictError` when the vault has no mux ids left.

Every call allocates a **new** address, so a customer can have many (one per invoice, for example). The call is idempotent only through its key: pass `idempotencyKey` if you may repeat it and want the same address back.

```ts
const invoiceId = "2026-114";
const destination = await muxpay.destinations.create(
  { customerId: customer.id, vaultId, label: `invoice ${invoiceId}` },
  { idempotencyKey: `destination-invoice-${invoiceId}` },
);
console.log(destination.wAddress);
```

### `destinations.list(params?)`

`GET /destinations`, scope `read`. A `Paginated<Destination>`. `params` is `{ customerId?, vaultId?, limit?, cursor? }`.

### `destinations.get(id)`

`GET /destinations/{id}`, scope `read`. `NotFoundError` for an unknown id or another tenant's.

## Payments

A payment is a transfer into a vault that the indexer read from the chain. Payments are created by the indexer, never by you.

```ts
type PaymentStatus = "confirmed" | "unattributed" | "reversed";

interface Payment {
  id: string;
  status: PaymentStatus;
  customerId: string | null; // null while unattributed
  destinationId: string | null; // null while unattributed, and for a payment assigned by hand
  vaultId: string;
  assetId: string;
  amount: string; // base units
  from: string | null; // the sender's address; null for a mint
  txHash: string; // chain evidence: the transaction
  ledger: number; // chain evidence: the ledger it closed in
  eventId: string; // chain evidence: the contract event
  occurredAt: string; // when the ledger closed
}
```

`txHash`, `ledger` and `eventId` are the evidence: with them anyone can find the transfer on a block explorer. See [the payment object](../api/README.md#payment-object-shape).

### `payments.list(params?)`

`GET /payments`, scope `read`. A `Paginated<Payment>`, oldest first. All filters are optional and combine with AND.

| Param | Type | Meaning |
|---|---|---|
| `customerId` | `string` | Payments of this customer |
| `status` | `PaymentStatus` | `confirmed`, `unattributed` or `reversed` |
| `assetId` | `string` | One asset |
| `vaultId` | `string` | One vault |
| `from` | `string` | `occurredAt` at or after this time (**inclusive**). ISO 8601 with a time and a `Z` or an offset |
| `to` | `string` | `occurredAt` before this time (**exclusive**) |
| `limit`, `cursor` | | See [pagination](#pagination) |

`from` must be before `to`, or the call fails with `ValidationError`. Using the same value as one call's `to` and the next call's `from` splits a period with no gap and no overlap.

```ts
// Everything that arrived in December 2026 and has no owner yet.
for await (const payment of muxpay.payments.list({
  status: "unattributed",
  from: "2026-12-01T00:00:00Z",
  to: "2027-01-01T00:00:00Z",
})) {
  console.log(payment.id, payment.amount, payment.from);
}
```

### `payments.get(id)`

`GET /payments/{id}`, scope `read`. Returns the `Payment` with its chain evidence. `NotFoundError` for an unknown id or another tenant's.

### `payments.postings(id)`

`GET /payments/{id}/postings`, scope `read`. The ledger entries that book the payment: its own journal, then the journal of a reversal or an adjustment that came after it. This is how you show **why** a balance is what it is.

```ts
interface PaymentPostings {
  paymentId: string;
  journals: {
    id: string;
    kind: "payment" | "reversal" | "adjustment";
    createdAt: string;
    postings: {
      id: string; // sequence number, as a decimal string
      account: { id: string; type: AccountType; vaultId: string | null; customerId: string | null };
      assetId: string;
      amount: string; // signed, base units
    }[];
  }[]; // oldest first
}

type AccountType = "vault_holdings" | "customer" | "unattributed" | "vault_outflows" | "reversal_payable";
```

Amounts are signed decimal strings: positive **debits** the account, negative **credits** it, and the postings of one journal add up to zero. The `AccountType` type is not exported by the SDK's root; use `PaymentPostings["journals"][number]["postings"][number]["account"]["type"]` if you need it.

## Vaults

A vault is the Soroban contract that holds the money. A vault is registered once, by an operator, with an `admin` key.

```ts
interface Vault {
  id: string;
  network: "testnet" | "mainnet";
  contractId: string; // C…
  wasmHash: string; // 64 hex characters
  status: "pending" | "verified" | "disabled"; // only a verified vault is followed by the indexer
  registeredFromLedger: string | null; // a string: ledgers are 64-bit
  createdAt: string;
  assets: { assetId: string; enabled: boolean }[];
}
```

### `vaults.register(input, options?)`

`POST /vaults`, scopes `write` and `admin`, strict rate limit. Registers a vault and returns the `Vault`. Input: `{ network, contractId }`. The contract must run Wasm code whose hash the deployment allows (`MUXPAY_VAULT_WASM_HASHES`).

Errors: `ValidationError` with `code: "vault_not_verified"` when the address has no contract, is not Wasm code or its hash is not allowed; `ConflictError` when another tenant registered the contract; `MuxPayApiError` with status `503` when the node cannot be reached. Registering a vault you already registered returns it again.

### `vaults.list(params?)`

`GET /vaults`, scope `read`. A `Paginated<Vault>`, with the assets each vault holds.

### `vaults.get(id)`

`GET /vaults/{id}`, scope `read`. `NotFoundError` for an unknown id or another tenant's.

### `vaults.enableAsset(vaultId, asset, options?)`

`POST /vaults/{id}/assets`, scopes `write` and `admin`. Lets a vault hold an asset; **without it the indexer ignores the asset's transfers into the vault**. `asset` is the asset's id, or `{ assetId }`. Returns `{ vaultId, assetId, enabled }`. Enabling again leaves it enabled.

```ts
await muxpay.vaults.enableAsset(vault.id, asset.id);
await muxpay.vaults.enableAsset(vault.id, { assetId: asset.id }); // the same call
```

Errors: `NotFoundError` for another tenant's vault or an unknown asset; `ConflictError` when the vault is disabled; `ValidationError` with `code: "asset_not_supported"` when the asset is on another network than the vault.

The per-asset report of what a vault holds has no method yet: see [the vault report recipe](recipes.md#read-what-a-vault-holds).

## Assets

An asset is a Stellar Asset Contract (SAC). Assets are the chain's, not a tenant's: registering a SAC someone already registered returns the existing record.

```ts
interface Asset {
  id: string;
  network: "testnet" | "mainnet";
  sacContractId: string; // C…
  code: string; // "XLM" for the native asset
  issuer: string | null; // null for the native asset
  decimals: number; // how many decimals the base units have; 7 for a classic Stellar asset
}
```

### `assets.register(input, options?)`

`POST /assets`, scopes `write` and `admin`, strict rate limit. Input: `{ network, sacContractId }`. The code, issuer and decimals are read from the chain. Returns the `Asset`.

Errors: `ValidationError` with `code: "asset_not_supported"` when the address has no contract, is not a SAC or cannot be read; `MuxPayApiError` with status `503` when the node cannot be reached.

### `assets.list(params?)`

`GET /assets`, scope `read`. A `Paginated<Asset>`: the assets of this deployment's network, the same for every tenant.

## Webhook endpoints

The URLs MuxPay calls when something happens. Every method needs an `admin` key, takes the strict rate limit (10 a minute per key by default) and **sends no `Idempotency-Key`**; see [calls that refuse the key](configuration.md#calls-that-refuse-the-key).

```ts
interface WebhookEndpoint {
  id: string;
  url: string;
  events: WebhookEventType[]; // "payment.confirmed" | "payment.unattributed" | "payment.reversed" | "reconciliation.mismatch"
  status: "active" | "disabled";
  createdAt: string;
  disabledAt: string | null;
}
```

### `webhookEndpoints.create(input)`

`POST /webhook-endpoints`, scopes `write` and `admin`. Input: `{ url, events }`, with at least one event and none repeated. Returns the endpoint **with its signing secret, shown only now**.

```ts
const endpoint = await muxpay.webhookEndpoints.create({
  url: "https://shop.example.com/hooks/muxpay",
  events: ["payment.confirmed", "payment.unattributed", "payment.reversed"],
});
saveSecret(endpoint.id, endpoint.secret); // whsec_…: put it in your secret store now; it cannot be read again
```

The URL must be `https` and must not point to a private, loopback or link-local address (the API refuses it with `ValidationError`). An endpoint receives the events that happen **after** it is created, never earlier ones.

### `webhookEndpoints.list()`

`GET /webhook-endpoints`, scopes `read` and `admin`. Returns `{ data: WebhookEndpoint[] }`, oldest first, disabled endpoints included. Never a secret.

### `webhookEndpoints.rotateSecret(id)`

`POST /webhook-endpoints/{id}/rotate-secret`, scopes `write` and `admin`. Issues a new secret, returned once. The old secret keeps being signed alongside until `previousSecretExpiresAt` (24 hours by default), so you can switch without losing a delivery. See [rotating a secret](webhooks.md#rotating-a-secret).

```ts
interface RotatedWebhookEndpoint extends WebhookEndpoint {
  secret: string; // the new secret
  previousSecretExpiresAt: string | null; // null when the deployment has no overlap
}
```

Errors: `NotFoundError`; `ConflictError` when the endpoint is disabled.

### `webhookEndpoints.disable(id, options?)`

`DELETE /webhook-endpoints/{id}`, scopes `write` and `admin`. Stops deliveries and returns the endpoint with `status: "disabled"`. Disabling a disabled endpoint is harmless. The record stays, so the delivery log keeps its history.

## `apiKeys`

The keys of your own tenant. `current` needs only `read`; the others need `admin`.

```ts
interface ApiKey {
  id: string;
  prefix: string; // the public part of the key, 12 hex characters; never enough to use it
  scopes: ("read" | "write" | "admin")[];
  status: "active" | "revoked" | "expired";
  createdAt: string;
  lastUsedAt: string | null; // updated at most once a minute
  expiresAt: string | null;
  revokedAt: string | null;
}
```

### `apiKeys.current()`

`GET /api-keys/current`, scope `read`. Returns `{ id, scopes }` of the key that makes the call. Use it to refuse to start a service whose key can do more than it should.

```ts
const { scopes } = await muxpay.apiKeys.current();
if (scopes.includes("admin")) throw new Error("This service must not run with an admin key.");
```

### `apiKeys.list()`

`GET /api-keys`, scopes `read` and `admin`. Returns `{ data: ApiKey[] }`, oldest first, revoked and expired keys included. Never a key or a hash.

### `apiKeys.create(input)`

`POST /api-keys`, scopes `write` and `admin`. Input: `{ scopes, expiresInDays? }`: at least one scope, none repeated; `expiresInDays` from 1 to 365 (omit it for a key that never expires, which you should avoid). Returns the `ApiKey` plus `key`: the full key, **shown only now**. Only a hash of it is kept.

```ts
const created = await muxpay.apiKeys.create({ scopes: ["read"], expiresInDays: 90 });
saveSecret("reporting-key", created.key);
```

### `apiKeys.revoke(id, options?)`

`DELETE /api-keys/{id}`, scopes `write` and `admin`. Revokes the key at once and returns it with `status: "revoked"`. A second call changes nothing. Errors: `NotFoundError` for an unknown id; `ConflictError` when the key you are revoking is **the one making the call** (a key cannot cut off its own session).

## Types

The root entry point re-exports the types of every request and response, so you rarely write one by hand:

```ts
import type { Customer, Payment, Destination, Vault, Asset, Balances, PaymentPostings, WebhookEndpoint, ApiKey } from "@muxpay/sdk";
import type { CreateCustomerInput, UpdateCustomerInput, CreateDestinationInput, RegisterVaultInput, RegisterAssetInput } from "@muxpay/sdk";
import type { Page, PageRequest, Paginated, ListPaymentsParams, ListDestinationsParams, MutationOptions } from "@muxpay/sdk";
```

`MutationOptions` is `{ idempotencyKey?: string }`, the optional last argument of every method that changes something and sends a key. `ListPaymentsParams` and `ListDestinationsParams` are the filters plus the page options.

The shapes come from the `@muxpay/shared` package, where Zod schemas define them; the SDK takes only their types, so no Zod ships in your bundle.
