# Recipes

Status: **Implemented**. Short answers to the tasks you will actually do, each a function you can paste. Every snippet assumes a client named `muxpay`, built as in [configuration](configuration.md). Where the SDK has no method yet, the recipe uses [`muxpay.http.request`](configuration.md#the-raw-http-layer), which keeps authentication, retries and typed errors. Longer programs are in [examples](examples.md).

- [Onboard a customer and give them an address](#onboard-a-customer-and-give-them-an-address)
- [Find a customer by your own id](#find-a-customer-by-your-own-id)
- [Show an amount to a person](#show-an-amount-to-a-person)
- [Read a customer's balance and what is behind it](#read-a-customers-balance-and-what-is-behind-it)
- [Export the payments of a period](#export-the-payments-of-a-period)
- [Wait for a payment](#wait-for-a-payment)
- [Link a payment to a block explorer](#link-a-payment-to-a-block-explorer)
- [Find the payments nobody owns](#find-the-payments-nobody-owns)
- [Give an unattributed payment to a customer](#give-an-unattributed-payment-to-a-customer)
- [Reverse a payment](#reverse-a-payment)
- [Move a balance between the unattributed pool and a customer](#move-a-balance-between-the-unattributed-pool-and-a-customer)
- [Read what a vault holds](#read-what-a-vault-holds)
- [Reconcile a vault](#reconcile-a-vault)
- [Read the delivery log and redeliver](#read-the-delivery-log-and-redeliver)
- [Rotate an API key](#rotate-an-api-key)
- [Repeat a call safely](#repeat-a-call-safely)
- [Test your code](#test-your-code)

## Onboard a customer and give them an address

Create the customer, then give them a destination on a vault. Pass your own idempotency keys so that running this twice (a retried job, a double click) gives one customer and one address.

```ts
import type { Customer, Destination } from "@muxpay/sdk";

export async function onboard(accountId: string, name: string, vaultId: string): Promise<{ customer: Customer; destination: Destination }> {
  const customer = await muxpay.customers.create({ externalId: accountId, name }, { idempotencyKey: `customer-${accountId}` });
  const destination = await muxpay.destinations.create({ customerId: customer.id, vaultId, label: `account ${accountId}` }, { idempotencyKey: `destination-${accountId}` });
  return { customer, destination };
}
```

Show `destination.wAddress` to the customer, or hand it to the system that pays them. If you want a **new address per invoice**, use a key per invoice (`destination-${invoiceId}`) and the `label` for the invoice number, so a payment's destination tells you which invoice it paid.

## Find a customer by your own id

The API has no filter on `externalId` yet, so walk the list. This is fine for a few thousand customers; for more, keep a table of your own that maps `externalId` to the customer `id`, which you get when you create one.

```ts
import type { Customer } from "@muxpay/sdk";

export async function findCustomerByExternalId(externalId: string): Promise<Customer | undefined> {
  for await (const customer of muxpay.customers.list({ limit: 100 })) {
    if (customer.externalId === externalId) return customer; // stops reading pages here
  }
  return undefined;
}
```

Leaving the loop early is safe: the iterator fetches a page only when it needs one.

## Show an amount to a person

Amounts are strings of base units. Divide with integers, never with floating point, using the asset's `decimals`:

```ts
export function formatAmount(amount: string, decimals: number): string {
  const negative = amount.startsWith("-");
  const digits = (negative ? amount.slice(1) : amount).padStart(decimals + 1, "0");
  const whole = digits.slice(0, digits.length - decimals);
  const fraction = digits.slice(digits.length - decimals).replace(/0+$/, "");
  return `${negative ? "-" : ""}${whole}${fraction === "" ? "" : `.${fraction}`}`;
}

formatAmount("250000000", 7); // "25"
formatAmount("15000000", 7); // "1.5"
formatAmount("1", 7); // "0.0000001"
```

To add, compare or subtract amounts, use `BigInt(amount)`. To go the other way, see `toBaseUnits` in the [sender helper](stellar.md#amounts).

## Read a customer's balance and what is behind it

```ts
export async function balanceReport(customerId: string): Promise<void> {
  const { balances } = await muxpay.customers.balances(customerId);
  const assets = new Map<string, number>();
  for await (const asset of muxpay.assets.list({ limit: 100 })) assets.set(asset.id, asset.decimals);

  for (const { assetId, amount } of balances) {
    console.log(assetId, amount, `(${assets.get(assetId) ?? "?"} decimals)`);
  }

  // The payments that make the balance up, with the chain evidence of each.
  for await (const payment of muxpay.payments.list({ customerId, status: "confirmed" })) {
    console.log(payment.occurredAt, payment.amount, payment.txHash);
  }
}
```

The balance comes from the ledger postings, not from adding up payments, so a reversal or an adjustment is already in it. To explain one payment's effect, `muxpay.payments.postings(payment.id)` gives the journals.

## Export the payments of a period

`from` is inclusive and `to` is exclusive, so consecutive periods neither overlap nor leave a gap.

```ts
import type { Payment } from "@muxpay/sdk";

export async function paymentsOfMonth(year: number, month: number): Promise<Payment[]> {
  const from = new Date(Date.UTC(year, month - 1, 1)).toISOString();
  const to = new Date(Date.UTC(year, month, 1)).toISOString();
  const payments: Payment[] = [];
  for await (const payment of muxpay.payments.list({ from, to, limit: 100 })) payments.push(payment);
  return payments;
}
```

For a very large export, write each payment out as you read it instead of collecting them: memory then stays at one page.

## Wait for a payment

Use a [webhook](webhooks.md) when you can: it tells you the moment the payment is booked. When you cannot (a script, a test), poll the customer's payments:

```ts
import type { Payment } from "@muxpay/sdk";

export async function waitForPayment(customerId: string, since: string, timeoutMs = 60_000): Promise<Payment> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for await (const payment of muxpay.payments.list({ customerId, from: since })) return payment;
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
  throw new Error(`No payment for ${customerId} within ${timeoutMs} ms`);
}
```

The indexer books a payment within a few ledgers of the transfer (a ledger closes about every 5 seconds), so poll every couple of seconds and no faster: each poll counts against your rate limit.

## Link a payment to a block explorer

A payment carries the transaction hash, so anyone can check it independently. For Stellar Expert (the network goes in the path):

```ts
import type { Payment } from "@muxpay/sdk";

export function explorerUrl(payment: Payment, network: "testnet" | "public"): string {
  return `https://stellar.expert/explorer/${network}/tx/${payment.txHash}`;
}
```

## Find the payments nobody owns

A transfer that reaches a vault without a known mux id is never dropped: it is booked as `unattributed` and waits for an owner. Look at them regularly, or subscribe to `payment.unattributed`.

```ts
export async function unattributedReport(): Promise<void> {
  for await (const payment of muxpay.payments.list({ status: "unattributed" })) {
    console.log(payment.id, payment.amount, "from", payment.from ?? "a mint", "tx", payment.txHash);
  }
}
```

Typical causes: a payer who sent to the vault's plain `C…` address instead of a customer's `W…`, or a mux id nobody owns. The `from` address and `txHash` are your leads for finding the payer.

## Give an unattributed payment to a customer

Once you know whose it is, assign it. This needs an `admin` key, takes a reason (it is written to the audit trail) and answers the payment, now `confirmed` with no destination. A `payment.confirmed` webhook follows, with `destinationId: null`.

```ts
import type { Payment } from "@muxpay/sdk";

export async function assignPayment(paymentId: string, customerId: string, reason: string): Promise<Payment> {
  return muxpay.http.request<Payment>({
    method: "POST",
    path: `/payments/${encodeURIComponent(paymentId)}/assignment`,
    body: { customerId, reason },
    idempotencyKey: `assign-${paymentId}`,
  });
}
```

Errors: `NotFoundError` for an unknown payment or customer; `ConflictError` when the payment is not `unattributed` or the pool no longer holds the amount; `ValidationError` without a reason.

## Reverse a payment

A reversal takes a payment out of the books: it becomes `reversed` (final), and the amount moves from the customer (or the unattributed pool) to what the vault **owes back** to the payer. The money is still in the vault; reversing does not send anything on chain. A `payment.reversed` webhook follows. It needs an `admin` key and a reason.

```ts
import type { Payment } from "@muxpay/sdk";

export async function reversePayment(paymentId: string, reason: string): Promise<Payment> {
  return muxpay.http.request<Payment>({
    method: "POST",
    path: `/payments/${encodeURIComponent(paymentId)}/reversal`,
    body: { reason },
    idempotencyKey: `reverse-${paymentId}`,
  });
}
```

Errors: `NotFoundError`; `ConflictError` when the payment is already reversed or the account that holds it no longer has the amount. Paying the money back to the payer is your own transfer, outside MuxPay.

## Move a balance between the unattributed pool and a customer

An adjustment changes **whose** money it is, never how much the vault holds: `credit_customer` takes from the vault's unattributed money and gives it to the customer; `debit_customer` gives it back to the pool. It needs an `admin` key and a reason.

```ts
export async function creditCustomer(input: { vaultId: string; assetId: string; customerId: string; amount: string; reason: string }): Promise<{ id: string }> {
  return muxpay.http.request<{ id: string }>({
    method: "POST",
    path: "/adjustments",
    body: { ...input, direction: "credit_customer" },
  });
}
```

`amount` is a string of base units. The answer is `201` with the adjustment; its `id` is the journal. `ConflictError` when the giving side holds less than `amount`.

## Read what a vault holds

The books' view of a vault, per asset, with the unattributed part apart:

```ts
import type { VaultBalances } from "@muxpay/sdk";

export async function vaultReport(vaultId: string): Promise<VaultBalances> {
  return muxpay.http.request<VaultBalances>({ method: "GET", path: `/vaults/${encodeURIComponent(vaultId)}/balances` });
}
```

For each asset: `total = attributed + unattributed + owedBack − outflows`. `attributed` is what customers were credited, `unattributed` waits for an owner, `owedBack` is what reversals set aside to be paid back, and `outflows` is what left the vault with no customer behind it. `total` can be negative when more left than the books saw arrive, for example money that was in the vault before it was registered.

## Reconcile a vault

Compare the books with the chain. The call asks the Stellar node, so it takes the strict rate limit (10 a minute per key by default); run it on a schedule, not on every page view.

```ts
interface Reconciliation {
  status: "matched" | "mismatch" | "in_flight";
  onChainBalance: string;
  subledgerBalance: string;
  difference: string; // onChain - books; above zero when the chain holds more
  indexedLedger: number;
  chainLedger: number;
  lagLedgers: number;
  causes: ("unindexed_ledger" | "unattributed" | "clawback")[];
  webhookQueued: boolean;
}

export async function reconcile(vaultId: string, assetId: string): Promise<Reconciliation> {
  return muxpay.http.request<Reconciliation>({ method: "POST", path: "/reconciliations", body: { vaultId, assetId } });
}
```

| `status` | Meaning | Do |
|---|---|---|
| `matched` | The books agree with the chain | Nothing |
| `in_flight` | They differ, but the indexer is only a few ledgers behind (5 by default), so it may just be ledgers not applied yet | Ask again in a few seconds. No webhook is sent |
| `mismatch` | They differ | Read `causes`: they are candidates, not proofs. A `reconciliation.mismatch` webhook is queued once per chain ledger and difference |

`ValidationError` with `code: "asset_not_supported"` means the vault does not hold that asset; `503` means the node could not be reached.

## Read the delivery log and redeliver

Every webhook delivery is logged with each attempt: the status your endpoint answered, how long it took and why it failed. Never the payload or your response body.

```ts
import type { Page } from "@muxpay/sdk";

interface WebhookDelivery {
  id: string;
  eventId: string;
  endpointId: string;
  status: "pending" | "delivered" | "failed";
  attemptCount: number;
  lastStatusCode: number | null;
  lastError: string | null;
  nextAttemptAt: string | null;
  deliveredAt: string | null;
  createdAt: string;
  attempts: { attemptNumber: number; attemptedAt: string; statusCode: number | null; durationMs: number; error: string | null }[];
}

export async function failedDeliveries(endpointId: string): Promise<WebhookDelivery[]> {
  const page = await muxpay.http.request<Page<WebhookDelivery>>({ method: "GET", path: "/webhook-deliveries", query: { endpointId, status: "failed", limit: 100 } });
  return page.data;
}

export async function redeliver(deliveryId: string): Promise<WebhookDelivery> {
  // Same event id and same bytes; a `pending` delivery or a disabled endpoint is a ConflictError.
  return muxpay.http.request<WebhookDelivery>({ method: "POST", path: `/webhook-deliveries/${encodeURIComponent(deliveryId)}/redeliver` });
}
```

`redeliver` needs the `write` scope and takes the strict rate limit. Because your receiver [deduplicates on the event id](webhooks.md#running-a-receiver-safely), a redelivery of an event you already handled does no harm.

## Rotate an API key

Make the new key, switch your service to it, then revoke the old one. The call that revokes must use a **different** key from the one it revokes.

```ts
export async function rotateKey(oldKeyId: string): Promise<string> {
  const created = await muxpay.apiKeys.create({ scopes: ["read", "write"], expiresInDays: 90 });
  // 1. Store created.key in your secret store now: it is shown only once.
  // 2. Deploy the service with the new key and check that it works.
  // 3. Then revoke the old key from a client that uses the new one (or another admin key):
  //    await newClient.apiKeys.revoke(oldKeyId);
  return created.key;
}
```

[`apiKeys.list()`](api-reference.md#apikeys) shows `lastUsedAt` for each key, which tells you when nothing uses the old one any more.

## Repeat a call safely

The SDK already repeats a call that failed in transit, with one key. To make a call safe to repeat **later**, from a job that may run twice, a queue that redelivers or a user who clicks twice, give it a key derived from the thing it is about:

```ts
export async function createCustomerOnce(orderId: string): Promise<string> {
  const customer = await muxpay.customers.create({ externalId: `order-${orderId}` }, { idempotencyKey: `create-customer-order-${orderId}` });
  return customer.id;
}
```

The API remembers a key for 24 hours. Within that time the second call returns the **first** response without creating anything. The same key with a different body is a `422` (`idempotency_key_reuse`), which tells you something upstream changed. The rules are [in configuration](configuration.md#idempotency).

## Test your code

Three levels, from cheap to real.

**1. A fake `fetch`.** The client takes a `fetch`, so a test needs no network and no running API:

```ts
import { MuxPay } from "@muxpay/sdk";

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

export async function demo(): Promise<void> {
  const calls: { url: string; method: string | undefined }[] = [];
  const client = new MuxPay({
    baseUrl: "http://localhost:3000",
    apiKey: "test-key",
    maxRetries: 0,
    fetch: async (url, init) => {
      calls.push({ url, method: init.method });
      return jsonResponse(404, { type: "about:blank", title: "Not Found", status: 404, code: "not_found", detail: "Customer not found." }, { "x-request-id": "req-1" });
    },
  });

  await client.customers.get("0192f1b8-2222-7222-8222-222222222222").catch((error: unknown) => {
    console.log(error instanceof Error ? error.name : error); // "NotFoundError"
  });
  console.log(calls); // [{ url: "http://localhost:3000/v1/customers/0192f1b8-…", method: "GET" }]
}
```

Set `maxRetries: 0` in tests, or inject a `fetch` that fails once and then succeeds, to test your retry handling. To test a webhook receiver, [sign a body](webhooks.md#testing-a-receiver) yourself.

**2. A local API.** The [quickstart](quickstart.md#part-1-your-own-api-a-customer-a-webhook) starts a real API against a throwaway database in a few minutes. It needs no blockchain account until you want a payment to arrive.

**3. A testnet run.** [Part 2 of the quickstart](quickstart.md#part-2-a-payment-from-stellar-testnet) pays a destination on Stellar testnet with the [sender helper](stellar.md). It costs testnet XLM only.

The SDK's own tests are in [`packages/sdk/src`](../../packages/sdk/src): `npx vitest run --project @muxpay/sdk` runs the SDK's unit tests (`npm test` runs every package's), and `npm run test:contract` runs the SDK against a real API and checks it against the OpenAPI snapshot. See [contributing](contributing.md#tests).
