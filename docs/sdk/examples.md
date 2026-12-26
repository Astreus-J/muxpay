# Examples

Status: **Implemented**. Four small programs that each do a whole job, in TypeScript with no framework beyond Node, so you can read them top to bottom and copy the one that is close to yours. [Recipes](recipes.md) has the one-function answers; [the quickstart](quickstart.md) has the programs that ship in `packages/sdk/examples` and that the tests run.

All four read their settings from the environment (`MUXPAY_API_URL`, `MUXPAY_API_KEY` and so on) and never print a key or a secret. They are examples: they keep state in memory and have no authentication of their own; a service you ship needs both.

## 1. A checkout: a destination per order, a webhook that marks it paid

The shape of most integrations. `POST /orders` makes a customer and an address for an order and shows the address to pay; the webhook marks the order paid when a confirmed payment reaches that address.

```ts
import { createServer } from "node:http";
import { MuxPay } from "@muxpay/sdk";
import { MuxPaySignatureError, MuxPayWebhookEventError, verifyWebhook } from "@muxpay/sdk/webhooks";

const muxpay = new MuxPay({ baseUrl: process.env.MUXPAY_API_URL!, apiKey: process.env.MUXPAY_API_KEY! });
const vaultId = process.env.MUXPAY_VAULT_ID!;
const webhookSecret = process.env.MUXPAY_WEBHOOK_SECRET!;

type Order = { id: string; customerId: string; destinationId: string; address: string; paidAmount: string | null };
const orders = new Map<string, Order>(); // order id -> order. A real service keeps this in its database
const orderByDestination = new Map<string, string>();
const seenEvents = new Set<string>(); // a real service keeps this in a table with a unique constraint

async function readBody(request: AsyncIterable<Buffer>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk);
  return Buffer.concat(chunks);
}

createServer(async (request, response) => {
  try {
    if (request.method === "POST" && request.url === "/orders") {
      const id = crypto.randomUUID();
      // One customer and one address per order; the keys make a repeated request return the same ones.
      const customer = await muxpay.customers.create({ externalId: `order-${id}` }, { idempotencyKey: `customer-${id}` });
      const destination = await muxpay.destinations.create({ customerId: customer.id, vaultId, label: `order ${id}` }, { idempotencyKey: `destination-${id}` });
      orders.set(id, { id, customerId: customer.id, destinationId: destination.id, address: destination.wAddress, paidAmount: null });
      orderByDestination.set(destination.id, id);
      response.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify({ orderId: id, payTo: destination.wAddress }));
      return;
    }

    if (request.method === "POST" && request.url === "/hooks/muxpay") {
      const body = await readBody(request); // the raw bytes
      let event;
      try {
        const signature = request.headers["muxpay-signature"];
        event = verifyWebhook(body, typeof signature === "string" ? signature : undefined, webhookSecret);
      } catch (error) {
        if (error instanceof MuxPaySignatureError || error instanceof MuxPayWebhookEventError) return void response.writeHead(400).end();
        throw error;
      }
      if (seenEvents.has(event.id)) return void response.writeHead(200).end(); // already handled
      seenEvents.add(event.id);

      if (event.type === "payment.confirmed" && event.data.destinationId !== null) {
        const orderId = orderByDestination.get(event.data.destinationId);
        const order = orderId === undefined ? undefined : orders.get(orderId);
        if (order !== undefined) order.paidAmount = event.data.amount; // base units; compare with the price as a BigInt
      }
      response.writeHead(200).end();
      return;
    }

    response.writeHead(404).end();
  } catch (error) {
    console.error("request failed", error instanceof Error ? error.name : error);
    response.writeHead(500).end();
  }
}).listen(Number(process.env.PORT ?? 8080), "127.0.0.1");
```

What to notice: the order id is the idempotency key, so a retried request never creates a second address; the webhook handler verifies before it does anything, deduplicates on the event `id` and answers `2xx` only after it has recorded the event; and an order is matched by `destinationId`, which is exact, not by guessing from the amount or the sender. To be sure of a payment before shipping, confirm with `muxpay.payments.get(event.data.id)`.

## 2. A payer: pay a destination from a script

What a treasury job or a test harness does: pay a customer's address from an account it controls. It uses the [sender helper](stellar.md) and signs with its own key.

```ts
import { Asset, Keypair, Networks, rpc } from "@stellar/stellar-sdk";
import { MuxPay } from "@muxpay/sdk";
import { buildSacTransfer } from "@muxpay/sdk/stellar";

const muxpay = new MuxPay({ baseUrl: process.env.MUXPAY_API_URL!, apiKey: process.env.MUXPAY_API_KEY! });
const server = new rpc.Server(process.env.STELLAR_RPC_URL ?? "https://soroban-testnet.stellar.org");

async function pay(destinationId: string, amount: bigint): Promise<string> {
  const destination = await muxpay.destinations.get(destinationId);
  const payer = Keypair.fromSecret(process.env.PAYER_SECRET!); // from your secret store; never log it

  const account = await server.getAccount(payer.publicKey());
  const { transaction } = buildSacTransfer({
    source: payer.publicKey(),
    sequence: account.sequenceNumber(),
    destination: destination.wAddress,
    asset: new Asset(process.env.ASSET_CODE!, process.env.ASSET_ISSUER!),
    amount,
    networkPassphrase: Networks.TESTNET,
  });
  transaction.sign(payer);

  const sent = await server.sendTransaction(transaction);
  if (sent.status === "ERROR" || sent.status === "TRY_AGAIN_LATER") throw new Error(`The node did not accept the payment: ${sent.status}`);
  for (let attempt = 0; attempt < 30; attempt++) {
    const result = await server.getTransaction(sent.hash);
    if (result.status === rpc.Api.GetTransactionStatus.SUCCESS) return sent.hash;
    if (result.status === rpc.Api.GetTransactionStatus.FAILED) throw new Error(`The payment ${sent.hash} failed on the network.`);
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error(`The payment ${sent.hash} was not in a ledger after 30 s.`);
}

const hash = await pay(process.argv[2]!, BigInt(process.argv[3]!));
console.log("paid, tx", hash);
```

Run it as `node pay.ts <destination id> <amount in base units>`. The destination comes from MuxPay, so the program never types an address by hand. The amount is a `BigInt` of base units.

## 3. A nightly check: reconcile every vault and say what is wrong

Run it from a scheduler. It asks, for each vault and each asset the vault holds, whether the books match the chain, and exits non-zero on a mismatch so the scheduler can alert.

```ts
import { MuxPay } from "@muxpay/sdk";

const muxpay = new MuxPay({ baseUrl: process.env.MUXPAY_API_URL!, apiKey: process.env.MUXPAY_API_KEY! });

interface Reconciliation {
  status: "matched" | "mismatch" | "in_flight";
  difference: string;
  lagLedgers: number;
  causes: string[];
}

let failures = 0;
for await (const vault of muxpay.vaults.list({ limit: 100 })) {
  if (vault.status !== "verified") continue;
  for (const { assetId, enabled } of vault.assets) {
    if (!enabled) continue;
    let run = await muxpay.http.request<Reconciliation>({ method: "POST", path: "/reconciliations", body: { vaultId: vault.id, assetId } });
    if (run.status === "in_flight") {
      await new Promise((resolve) => setTimeout(resolve, 15_000)); // the indexer is a few ledgers behind: give it time
      run = await muxpay.http.request<Reconciliation>({ method: "POST", path: "/reconciliations", body: { vaultId: vault.id, assetId } });
    }
    console.log(vault.id, assetId, run.status, `difference ${run.difference}`, `lag ${run.lagLedgers}`, run.causes.join(",") || "no cause found");
    if (run.status !== "matched") failures += 1;
  }
}
process.exitCode = failures === 0 ? 0 : 1;
```

Each run asks the Stellar node and counts against the strict rate limit (10 a minute per key by default), so a deployment with many vault and asset pairs needs to space the runs out. The `reconciliation.mismatch` webhook is the other way to learn of a difference, without polling.

## 4. A monthly statement: export a customer's payments to CSV

Streams the payments page by page, so memory stays at one page however many there are.

```ts
import { createWriteStream } from "node:fs";
import { once } from "node:events";
import { MuxPay } from "@muxpay/sdk";

const muxpay = new MuxPay({ baseUrl: process.env.MUXPAY_API_URL!, apiKey: process.env.MUXPAY_API_KEY! });

const [customerId, year, month] = [process.argv[2]!, Number(process.argv[3]), Number(process.argv[4])];
const from = new Date(Date.UTC(year, month - 1, 1)).toISOString();
const to = new Date(Date.UTC(year, month, 1)).toISOString(); // exclusive: the next month's first instant

// The decimals of each asset, to print amounts the way a person reads them.
const decimals = new Map<string, number>();
for await (const asset of muxpay.assets.list({ limit: 100 })) decimals.set(asset.id, asset.decimals);

function format(amount: string, places: number): string {
  const digits = amount.padStart(places + 1, "0");
  const fraction = digits.slice(digits.length - places).replace(/0+$/, "");
  return digits.slice(0, digits.length - places) + (fraction === "" ? "" : `.${fraction}`);
}

const out = createWriteStream(`statement-${customerId}-${year}-${String(month).padStart(2, "0")}.csv`);
out.write("occurred_at,status,asset_id,amount,from,tx_hash,ledger\n");
let rows = 0;
for await (const payment of muxpay.payments.list({ customerId, from, to, limit: 100 })) {
  const amount = format(payment.amount, decimals.get(payment.assetId) ?? 0);
  if (!out.write([payment.occurredAt, payment.status, payment.assetId, amount, payment.from ?? "", payment.txHash, payment.ledger].join(",") + "\n")) await once(out, "drain");
  rows += 1;
}
out.end();
await once(out, "close");
console.log(`${rows} payment(s) written`);
```

Every row carries the transaction hash and the ledger, so whoever reads the statement can check each line on a block explorer without asking you.
