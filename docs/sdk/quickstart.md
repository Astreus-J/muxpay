# SDK quickstart

Status: **Implemented** for part 1 (K-06). Part 2 needs a vault on Stellar testnet and follows the [deployment runbook](../operations/deployment.md).

From a fresh checkout to a customer, its balances, its payments and a verified webhook, with `@muxpay/sdk`. The [SDK documentation](README.md) has the full reference. Part 1 needs no blockchain account and takes about fifteen minutes, most of it `npm ci`. Every command runs from the repository root.

Nothing here uses a real key: the values below are the placeholders of `.env.example`, and the API key is made on your machine in step 3. Never commit a `.env` file.

## Part 1: your own API, a customer, a webhook

**Needs:** Node 24 (`.nvmrc`), npm, Docker with Compose.

1. **Install and build.**

   ```bash
   npm ci
   npm run build:packages
   npm run build -w @muxpay/api
   ```

2. **Start the database and run the migrations.** Nothing loads `.env` by itself except Docker Compose, so every shell that runs the API or its tools loads it first.

   ```bash
   cp .env.example .env
   docker compose up -d --wait postgres redis
   set -a; . ./.env; set +a
   npm run db:migrate -w @muxpay/api
   ```

3. **Make a tenant and its API key.** The key is printed once, on the last line; keep it in a shell variable and never in a file you commit.

   ```bash
   export MUXPAY_API_KEY=$(node apps/api/dist/cli/seed-tenant.js --name quickstart --scopes read,write,admin --operator me | tail -n 1)
   ```

4. **Start the API** in a second terminal (load `.env` there too: `set -a; . ./.env; set +a`).

   ```bash
   npm run start:api -w @muxpay/api
   ```

   `curl -s localhost:3000/health/live` answers `{"status":"ok"}` when it is up. The indexer is not needed yet: it reads the chain, and part 1 does not.

5. **Run the example.**

   ```bash
   node packages/sdk/examples/quickstart.mjs
   ```

   It creates the customer `quickstart-alice` (a second run finds it again), prints its balances (none yet) and payments (none yet), and shows a typed error. [`quickstart.mjs`](../../packages/sdk/examples/quickstart.mjs) is the whole program; this is the core of it:

   ```js
   import { MuxPay } from "@muxpay/sdk";

   const muxpay = new MuxPay({ baseUrl: "http://localhost:3000", apiKey: process.env.MUXPAY_API_KEY });

   const customer = await muxpay.customers.create({ externalId: "quickstart-alice", name: "Alice" });
   const { balances } = await muxpay.customers.balances(customer.id);
   for await (const payment of muxpay.payments.list({ customerId: customer.id })) {
     console.log(payment.id, payment.status, payment.amount, payment.txHash);
   }
   ```

6. **Receive a webhook.** Start the receiver in a third terminal with the secret you will register. The secret is yours to choose for this local try; a real endpoint gets its own from the API in step 7.

   ```bash
   MUXPAY_WEBHOOK_SECRET=whsec_quickstart_local_only node packages/sdk/examples/webhook-receiver.mjs
   ```

   Send it a signed sample delivery from the first terminal, and then one whose body was changed after signing:

   ```bash
   MUXPAY_WEBHOOK_SECRET=whsec_quickstart_local_only node packages/sdk/examples/webhook-test-delivery.mjs
   MUXPAY_WEBHOOK_SECRET=whsec_quickstart_local_only node packages/sdk/examples/webhook-test-delivery.mjs --tamper
   ```

   The receiver prints `ACCEPTED evt_sample_… payment.confirmed …` for the first and `REJECTED no_matching_signature` for the second. The receiver is [`webhook-receiver.mjs`](../../packages/sdk/examples/webhook-receiver.mjs); its core is one call:

   ```js
   import { verifyWebhook } from "@muxpay/sdk/webhooks";

   // `body` is the request body exactly as it arrived (a Buffer or a string), never JSON.stringify(parsedBody).
   const event = verifyWebhook(body, request.headers["muxpay-signature"], process.env.MUXPAY_WEBHOOK_SECRET);
   if (event.type === "payment.confirmed") credit(event.data.customerId, event.data.amount);
   ```

   `verifyWebhook` throws `MuxPaySignatureError` (with a `code`) when the signature, the timestamp (300 seconds either way) or the header is wrong, and `MuxPayWebhookEventError` when the body is signed but is not an event of the catalog. Answer `2xx` once the event is safely stored; anything else is delivered again. See [webhook security](../security/webhook-security.md).

7. **Register the endpoint** so the API delivers real events to it. The response carries the endpoint's own secret **once**; use it as `MUXPAY_WEBHOOK_SECRET` from then on.

   ```js
   const endpoint = await muxpay.webhookEndpoints.create({ url: "https://your-host.example/muxpay", events: ["payment.confirmed"] });
   console.log(endpoint.secret); // whsec_..., shown only now
   ```

   The API refuses a URL that is not `https` or that points at a private or local address (SSRF guard). For a receiver on your own machine, such as the one in step 6, set `WEBHOOK_ALLOW_PRIVATE_TARGETS=true` in the API's environment, in development only.

When you are done: stop the API and the receiver with Ctrl-C, and `docker compose down -v` deletes the database.

## Part 2: a payment from Stellar (testnet)

A customer pays by sending the asset to a `W…` address that the API allocates on a vault. That needs a vault contract and an asset on testnet, which cost testnet XLM from Friendbot and a few minutes:

1. Follow steps 4 to 6 of the [deployment runbook](../operations/deployment.md#steps-f-06-c-05-c-06-dm-01-dm-02-and-dm-03-are-done) (testnet accounts, vault deploy, API and indexer started with the vault's Wasm hash allowed), then register the asset and the vault (`node scripts/demo/setup.ts` does both and creates three customers).
2. Run the quickstart with a vault: `MUXPAY_VAULT_ID=<the vault id> node packages/sdk/examples/quickstart.mjs`. It allocates a destination and prints the customer's `W…` address.
3. Pay that address. `@muxpay/sdk/stellar` builds the transaction (it never signs and never sees a secret key), and `node scripts/demo/run.ts` sends three payments from the demo accounts. The indexer records the payment within a few ledgers; `node scripts/demo/feed.ts` shows it arrive, and the quickstart's balances and payments lines fill in.

## What the SDK has, and does not

Resources: `customers`, `destinations`, `payments` (with async-iterator pagination and filters), `vaults`, `assets` and `webhookEndpoints`; typed errors; retries and idempotency keys; `buildSacTransfer` (`@muxpay/sdk/stellar`); `verifyWebhook` (`@muxpay/sdk/webhooks`). It has no method yet for payment reversal and assignment, adjustments or reconciliations: those routes are in the [API reference](../api/README.md) and can be called with `muxpay.http.request(...)`. Details per resource: the [SDK README](../../packages/sdk/README.md). The SDK is a workspace package of this repository and is not published to npm.

## Checked

`packages/sdk/src/package.test.ts` runs every example in this page against the built package and a stand-in API (the three programs, accepted and refused deliveries, a missing key or secret), and `npm run test:contract` runs the SDK against the real API. Steps 1 to 6 of part 1, and the registration of an `https` endpoint in step 7, were run once from a clean clone by their author on 2026-12-25 (dependencies from the offline npm cache, other host ports for Postgres, Redis and the API so they would not clash with other projects on that machine); the registration of a local `http` endpoint and part 2 were not run from this page. the acceptance criterion of K-06 asks for a run by someone who did not write them, and that has not happened yet.
