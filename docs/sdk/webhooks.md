# Webhooks

Status: **Implemented** (K-06). How a receiver of yours verifies what MuxPay sends, what the events contain and how to run a receiver safely. The design is in [webhook security](../security/webhook-security.md) and [ADR-0012](../architecture/decisions/0012-webhook-delivery.md); this page is the receiver's side.

```ts
import { verifyWebhook } from "@muxpay/sdk/webhooks";

// `body` is the request body exactly as it arrived (a Buffer, a Uint8Array or a string).
const event = verifyWebhook(body, request.headers["muxpay-signature"], process.env.MUXPAY_WEBHOOK_SECRET!);

if (event.type === "payment.confirmed") credit(event.data.customerId, event.data.amount);
```

## How a delivery looks

MuxPay sends an HTTP `POST` with a JSON body to the URL of an active [endpoint](api-reference.md#webhook-endpoints) that subscribed to the event type.

| Header | Value |
|---|---|
| `Content-Type` | `application/json` |
| `User-Agent` | `MuxPay-Webhooks/1` |
| `MuxPay-Signature` | `t=<unix seconds>,v1=<hex HMAC-SHA256>` (a second `v1` during a [rotation](#rotating-a-secret)) |
| `MuxPay-Event-Id` | The event's `id` (`evt_…`), the same on every attempt |
| `MuxPay-Delivery-Attempt` | `1` for the first attempt, then `2`, and so on |

The signature covers `"<t>.<raw body>"` with the endpoint's secret, so any change to the bytes breaks it. `t` is the time of **this attempt**, not of the event.

## Verifying a delivery

Two functions, both from `@muxpay/sdk/webhooks`:

| Function | Does | Returns |
|---|---|---|
| `verifyWebhook(body, header, secret, options?)` | Checks the signature, then parses the body and checks that it is an event of the catalog | The `WebhookEvent`, typed by its `type` |
| `verifyWebhookSignature(body, header, secret, options?)` | Checks the signature only | Nothing; throws on failure |

| Argument | Type | Meaning |
|---|---|---|
| `body` | `string \| Uint8Array` | The **raw** body. Never `JSON.stringify(parsedBody)`: re-serialising changes the bytes |
| `header` | `string \| null \| undefined` | The value of `MuxPay-Signature` |
| `secret` | `string` | The endpoint's secret, `whsec_…`, used whole as UTF-8 |
| `options.toleranceSeconds` | `number` | How far the signature time may be from now, either way. Default **300** |
| `options.now` | `Date` | The clock, for tests |

What `verifyWebhook` checks, in order:

1. The body is a string or bytes (`raw_body_required`) and the secret is a non-empty string (`invalid_secret`).
2. The header is `t=<digits>,v1=<64 hex>` with at least one `v1` (`malformed_header`). Other `key=value` parts are ignored, so a new signature scheme can be added later without breaking you.
3. The time is within the tolerance (`timestamp_out_of_tolerance`). This stops a captured request from being replayed later.
4. **Any** `v1` matches the HMAC of `"<t>.<body>"`, compared in constant time (`no_matching_signature`).
5. The body is UTF-8 JSON with a string `id`, a `type` that is in the catalog and a `data` object (`MuxPayWebhookEventError` otherwise).

A failure at 1 to 4 throws [`MuxPaySignatureError`](errors.md#muxpaysignatureerror) with that `code`; at 5, `MuxPayWebhookEventError`. Neither message contains the body, the secret or a signature. The fields of `data` are **not** re-validated: they are the ones the API documents, and you should read only the ones you need.

`verifyWebhook` is a pure function: it does no I/O and needs no client or API key.

### The raw body

This is the one rule that breaks receivers. The signature is over the bytes MuxPay sent. A framework that parses JSON before your handler runs gives you an object, and `JSON.stringify` of that object is **not** the same bytes (key order, spacing, number formatting). Configure the route to hand you the raw body, as in the [receivers below](#receivers).

## Events

Four types. The `data` of the first three is the [payment object](api-reference.md#payments), field for field.

| `type` | When | `data` |
|---|---|---|
| `payment.confirmed` | A payment was booked to a customer (it reached one of their destinations, or an administrator [assigned](recipes.md#give-an-unattributed-payment-to-a-customer) it) | Payment, `status: "confirmed"`, `customerId` set. `destinationId` is `null` for a payment assigned by hand |
| `payment.unattributed` | A transfer reached a vault with no known destination | Payment, `status: "unattributed"`, `customerId` and `destinationId` `null` |
| `payment.reversed` | An administrator [reversed](recipes.md#reverse-a-payment) a payment | Payment, `status: "reversed"`. It keeps the customer and destination it had, or `null` when it never had them |
| `reconciliation.mismatch` | A [reconciliation](recipes.md#reconcile-a-vault) found that the chain and the books differ | The vault, the asset, both balances, the difference, both ledgers and the candidate causes |

The envelope is the same for all of them:

```json
{
  "id": "evt_01J9Z6QK3M8D2V7B4C5F6G7H8A",
  "type": "payment.confirmed",
  "api_version": "v1",
  "created_at": "2026-12-17T14:03:12Z",
  "data": {
    "id": "0192f1c0-6666-7666-8666-666666666666",
    "status": "confirmed",
    "customerId": "0192f1b8-2222-7222-8222-222222222222",
    "destinationId": "0192f1bd-3333-7333-8333-333333333333",
    "vaultId": "0192f1a1-4444-7444-8444-444444444444",
    "assetId": "0192f19e-5555-7555-8555-555555555555",
    "amount": "250000000",
    "from": "GAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQDZ7H",
    "txHash": "5f2a9c3e1d4b6a8c0e2f4a6b8c0d2e4f6a8b0c2d4e6f8a0b2c4d6e8f0a2b4c6d",
    "ledger": 6314334,
    "eventId": "0027119858026061824-0000000000",
    "occurredAt": "2026-12-17T14:03:11Z"
  }
}
```

A `reconciliation.mismatch`:

```json
{
  "id": "evt_01J9Z6QK3M8D2V7B4C5F6G7H8C",
  "type": "reconciliation.mismatch",
  "api_version": "v1",
  "created_at": "2026-12-17T14:10:00Z",
  "data": {
    "vaultId": "0192f1a1-4444-7444-8444-444444444444",
    "assetId": "0192f19e-5555-7555-8555-555555555555",
    "onChainBalance": "1000000000",
    "subledgerBalance": "900000000",
    "difference": "100000000",
    "indexedLedger": 6314400,
    "chainLedger": 6314405,
    "causes": ["unindexed_ledger"]
  }
}
```

`difference` is `onChainBalance − subledgerBalance`, never zero. `causes` are candidates, not proofs: `unindexed_ledger`, `unattributed`, `clawback`; it can be empty. The full fixtures, which the tests use, are in [`packages/shared/fixtures/webhooks`](../../packages/shared/fixtures/webhooks).

### Typed events

`verifyWebhook` returns a `WebhookEvent`, a union discriminated by `type`. Narrow on `type` and TypeScript knows `data`:

```ts
import { verifyWebhook, type WebhookEvent } from "@muxpay/sdk/webhooks";

function handle(event: WebhookEvent): void {
  switch (event.type) {
    case "payment.confirmed":
      event.data.customerId; // string
      break;
    case "payment.unattributed":
      event.data.customerId; // null
      break;
    case "payment.reversed":
      event.data.customerId; // string | null
      break;
    case "reconciliation.mismatch":
      event.data.difference; // string
      break;
    default: {
      const unreachable: never = event; // a new type added to the catalog fails to compile here
      throw new Error(`Unhandled event ${(unreachable as { type: string }).type}`);
    }
  }
}
```

The exported helpers are `WEBHOOK_EVENT_TYPES`, `WEBHOOK_SIGNATURE_HEADER` (`"MuxPay-Signature"`) and `WEBHOOK_SIGNATURE_TOLERANCE_SECONDS` (300). The event types are `PaymentConfirmedEvent`, `PaymentUnattributedEvent`, `PaymentReversedEvent`, `ReconciliationMismatchEvent`, with their `…Data` types.

**New fields are additive** inside `api_version: "v1"`: ignore fields you do not know. A **new event type** is not: `verifyWebhook` refuses a type it does not know with a `MuxPayWebhookEventError`, so a receiver never acts on something it did not plan for. Upgrade the SDK when you subscribe to a new type.

## Receivers

Every receiver does the same four things: read the raw body, verify, store, answer `2xx`.

### Node `http` (the tested one)

This is [`examples/webhook-receiver.mjs`](../../packages/sdk/examples/webhook-receiver.mjs), which the SDK's tests run:

```js
import { createServer } from "node:http";
import { MuxPaySignatureError, MuxPayWebhookEventError, verifyWebhook, WEBHOOK_SIGNATURE_HEADER } from "@muxpay/sdk/webhooks";

const secret = process.env.MUXPAY_WEBHOOK_SECRET;

createServer((request, response) => {
  const chunks = [];
  request.on("data", (chunk) => chunks.push(chunk));
  request.on("end", () => {
    const body = Buffer.concat(chunks); // the bytes, untouched
    try {
      const event = verifyWebhook(body, request.headers[WEBHOOK_SIGNATURE_HEADER.toLowerCase()], secret);
      // store the event here, then answer
      response.writeHead(200).end();
    } catch (error) {
      if (!(error instanceof MuxPaySignatureError || error instanceof MuxPayWebhookEventError)) throw error;
      response.writeHead(400).end();
    }
  });
}).listen(4000, "127.0.0.1");
```

### Express

Mount the raw parser **on this route only**, before any `express.json()`:

```ts
import express from "express";
import { verifyWebhook, MuxPaySignatureError, MuxPayWebhookEventError } from "@muxpay/sdk/webhooks";

const app = express();

app.post("/hooks/muxpay", express.raw({ type: "application/json" }), (req, res) => {
  try {
    const event = verifyWebhook(req.body as Buffer, req.header("muxpay-signature"), process.env.MUXPAY_WEBHOOK_SECRET!);
    enqueue(event); // store it; do the work later
    res.sendStatus(200);
  } catch (error) {
    if (error instanceof MuxPaySignatureError || error instanceof MuxPayWebhookEventError) return void res.sendStatus(400);
    throw error;
  }
});
```

### Fastify

Keep the raw body with a content-type parser for this route:

```ts
import Fastify from "fastify";
import { verifyWebhook } from "@muxpay/sdk/webhooks";

const app = Fastify();
app.addContentTypeParser("application/json", { parseAs: "buffer" }, (_request, body, done) => done(null, body));

app.post("/hooks/muxpay", async (request, reply) => {
  const event = verifyWebhook(request.body as Buffer, request.headers["muxpay-signature"] as string | undefined, process.env.MUXPAY_WEBHOOK_SECRET!);
  enqueue(event);
  return reply.code(200).send();
});
```

Registering the parser on the app changes every JSON route; put the receiver in its own plugin to scope it.

### Next.js (App Router, Node runtime)

```ts
import { verifyWebhook } from "@muxpay/sdk/webhooks";

export const runtime = "nodejs"; // verifyWebhook needs node:crypto

export async function POST(request: Request): Promise<Response> {
  const body = await request.text(); // the raw body, as a string
  try {
    const event = verifyWebhook(body, request.headers.get("muxpay-signature"), process.env.MUXPAY_WEBHOOK_SECRET!);
    await enqueue(event);
    return new Response(null, { status: 200 });
  } catch {
    return new Response(null, { status: 400 });
  }
}
```

The Express, Fastify and Next.js snippets follow each framework's documented API for reading the raw body; only the Node `http` receiver is run by the SDK's tests. Check the pattern against the version of the framework you use.

## Running a receiver safely

- **Verify before anything else.** Do not parse, log or act on a body that has not been verified. Answer `400` to a failed one, with an empty body.
- **Answer fast, work later.** MuxPay waits **10 seconds** for a `2xx`; a slower answer is a failure and is retried. Store the event (a database row, a queue message) and answer; do the work afterwards.
- **Be idempotent.** Delivery is **at least once**: the same event can arrive twice (a retry after your `2xx` was lost, or a manual redelivery). Keep the event `id` (or the `MuxPay-Event-Id` header) in a table with a unique constraint and ignore one you have seen. The `id` is the same on every attempt.
- **Do not depend on order.** Events can arrive out of order, especially after retries. A `payment.reversed` can reach you before the `payment.confirmed` that was retried. Use `data.status` and `data.id`, not the order of arrival.
- **Answer `2xx` only when it is safe.** Anything else, including `3xx` (redirects are not followed), is retried. Do not answer `2xx` and then fail to store the event.
- **Do not answer `410` by accident.** `410 Gone` tells MuxPay the endpoint is gone: it **disables** the endpoint and stops sending.
- **For high-value actions, ask the API.** Before you ship goods against a payment, confirm it with `muxpay.payments.get(event.data.id)`, an authenticated call, instead of trusting only the webhook.
- **Keep the secret out of code.** Read `whsec_…` from your secret store. One secret belongs to one endpoint.

### What MuxPay does when you do not answer `2xx`

It tries again on a schedule: 10 seconds, 1 minute, 5 minutes, 30 minutes, 2 hours, 6 hours, 12 hours and 24 hours after the failure, each wait with ±20 % jitter. That is nine attempts over about two days. After the last one the delivery is `failed`; it stays in the delivery log, and an administrator can [redeliver it](recipes.md#read-the-delivery-log-and-redeliver) with the same event id and the same bytes.

## Rotating a secret

```ts
const rotated = await muxpay.webhookEndpoints.rotateSecret(endpoint.id);
saveSecret(endpoint.id, rotated.secret); // the new one, shown once
```

For 24 hours by default (`previousSecretExpiresAt` says when) every delivery carries **two** `v1` values, one per secret: `t=…,v1=<new>,v1=<old>`. `verifyWebhook` accepts a match with either, so switch the secret you verify with **whenever you like inside that window** and no delivery is lost:

1. Call `rotateSecret` and store the new secret.
2. Deploy your receiver with the new secret. Deliveries signed with both still verify.
3. Wait for `previousSecretExpiresAt`: from then on only the new signature is sent.

A rotation you start while the window is open replaces the older secret: only the current one and the one just before it are ever signed.

## Testing a receiver

Sign a body with a secret of your choosing and send it:

```ts
import { createHmac } from "node:crypto";

function sign(body: string, secret: string, at = Math.floor(Date.now() / 1000)): string {
  const v1 = createHmac("sha256", secret).update(`${at}.${body}`).digest("hex");
  return `t=${at},v1=${v1}`;
}

const body = JSON.stringify({ id: "evt_test_1", type: "payment.confirmed", api_version: "v1", created_at: new Date().toISOString(), data: { /* … */ } });
const header = sign(body, "whsec_test_only");
// POST body with the header "MuxPay-Signature: <header>" to your receiver
```

The repository ships a ready sender: [`webhook-test-delivery.mjs`](../../packages/sdk/examples/webhook-test-delivery.mjs) signs a sample `payment.confirmed` and posts it to a local receiver, and its `--tamper` switch changes the body after signing, so you can watch a rejection. The [quickstart](quickstart.md#part-1-your-own-api-a-customer-a-webhook) runs both. For signature test vectors in any language see [`signature-vectors.json`](../../packages/shared/fixtures/webhooks/signature-vectors.json).

## Writing a verifier in another language

The algorithm is two lines: the header is `t=<unix>,v1=<hex>`, and `v1 = hex(HMAC-SHA256(secret, "<t>.<raw body>"))`, with the secret used whole, `whsec_` prefix included, as UTF-8 bytes. Compare in constant time, reject if `|now − t| > 300`, and accept if **any** `v1` matches. The vectors file has cases for tolerance edges, a changed body, the wrong secret, a rotation and malformed headers.
