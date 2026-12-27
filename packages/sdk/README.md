# @muxpay/sdk

Status: **Published** on npm, for Stellar **testnet** only. The TypeScript client for the [MuxPay](https://github.com/Astreus-J/muxpay) API: payment identification, indexing and reconciliation on Stellar, with one CAP-84 muxed contract address (`W...`) for each of your customers.

This is the client, not the service. It talks to a MuxPay API that you run yourself; there is no hosted MuxPay API.

```bash
npm install @muxpay/sdk
```

- No runtime dependencies. It uses the platform's `fetch` and `crypto`.
- ES modules and CommonJS, with TypeScript declarations for both.
- Node 24 (the version it is tested on), or another runtime with a global `fetch` and the Web Crypto `randomUUID`.
- Not audited. Testnet only. Read [what is not built](https://github.com/Astreus-J/muxpay#known-limits) before relying on it.

## Quick start

```ts
import { MuxPay } from "@muxpay/sdk";

const muxpay = new MuxPay({
  apiKey: process.env.MUXPAY_API_KEY!,
  baseUrl: "https://api.example.com", // your MuxPay API; https only, except localhost
});

// One customer, one destination: a W... address that only this customer pays into.
const customer = await muxpay.customers.create({ externalId: "acme", name: "Acme" });
const destination = await muxpay.destinations.create({ customerId: customer.id, vaultId });
console.log(destination.wAddress); // W...

// Confirmed payments of that customer, read from the chain and booked in the ledger.
for await (const payment of muxpay.payments.list({ customerId: customer.id, status: "confirmed" })) {
  console.log(payment.id, payment.amount, payment.txHash);
}

const balances = await muxpay.customers.balances(customer.id);
```

`vaultId` is a vault you registered with `muxpay.vaults.register(...)`. The [quickstart](https://muxpay-landing.vercel.app/docs/quickstart/) runs the whole thing against a local API in about fifteen minutes.

## What it gives you

| Part | What it does |
|---|---|
| `customers`, `destinations`, `payments`, `vaults`, `assets`, `webhookEndpoints`, `apiKeys` | Typed methods for the API's routes. Lists are async iterables that read page after page. |
| Typed errors | `MuxPayError`, with `AuthenticationError`, `PermissionError`, `NotFoundError`, `ConflictError`, `ValidationError` and `RateLimitError`; each has a stable `code`. |
| Retries and idempotency | Network errors, timeouts, `429` and `5xx` are retried with backoff; mutating calls send an `Idempotency-Key`. |
| `@muxpay/sdk/webhooks` | `verifyWebhook(rawBody, header, secret)` checks the HMAC signature and returns a typed event. |
| `@muxpay/sdk/stellar` | `buildSacTransfer(...)` builds an unsigned transfer to a `W...` address. It never signs and never sees a secret key. |

## Verify a webhook

```ts
import { verifyWebhook } from "@muxpay/sdk/webhooks";

// `rawBody` is the request body exactly as it arrived, not a parsed object.
const event = verifyWebhook(rawBody, request.headers["muxpay-signature"], endpointSecret); // throws on a bad signature
if (event.type === "payment.confirmed") {
  credit(event.data.customerId, event.data.amount);
}
```

## Pay a customer's address (optional)

The `/stellar` entry point needs `@stellar/stellar-sdk` 17.3.0 or later, an optional peer dependency that you install yourself. Everything else works without it.

```bash
npm install @stellar/stellar-sdk
```

```ts
import { Networks } from "@stellar/stellar-sdk";
import { buildSacTransfer } from "@muxpay/sdk/stellar";

const { transaction } = buildSacTransfer({
  source: payer.publicKey(), // a G... public account, never an S... secret key
  sequence: account.sequenceNumber(),
  destination: destination.wAddress,
  asset, // a Stellar asset, or Asset.native()
  amount: 25_0000000n, // base units, as a bigint or a decimal string
  networkPassphrase: Networks.TESTNET,
});
transaction.sign(payerKeypair); // your own signing step; the helper never signs
```

## Documentation

- [SDK documentation](https://muxpay-landing.vercel.app/docs/): the quickstart, configuration, the API reference, errors, webhooks and recipes. In Portuguese: [documentação do SDK](https://muxpay-landing.vercel.app/pt-br/docs/).
- [Source and issues](https://github.com/Astreus-J/muxpay), including the [changelog](https://github.com/Astreus-J/muxpay/blob/main/CHANGELOG.md).

## License

Apache-2.0.
