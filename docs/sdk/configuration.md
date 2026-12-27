# Configuration

Status: **Implemented** (K-02). How to build the client, and what it does on every call: timeouts, retries, idempotency keys and request ids. The method-by-method reference is in the [API reference](api-reference.md).

## Creating the client

```ts
import { MuxPay } from "@muxpay/sdk";

const muxpay = new MuxPay({
  baseUrl: "https://api.example.com",
  apiKey: process.env.MUXPAY_API_KEY!,
  timeoutMs: 10_000,
  maxRetries: 2,
});
```

`new MuxPay(options)` checks its options at once and throws a `MuxPayError` with a message that says which one is wrong. Nothing is sent over the network until the first call. Create **one client per API key** and reuse it: it holds no connection and no state beyond the options, so sharing it across requests is safe.

| Option | Type | Default | Meaning |
|---|---|---|---|
| `apiKey` | `string` | required | The key, sent as `Authorization: Bearer <key>`. Non-empty, visible ASCII only (no spaces or control characters). It is kept in a private field and never appears in an error message |
| `baseUrl` | `string` | required | Where the API lives. There is **no default host**. `https` only, except `http://localhost`, `http://127.0.0.1` and `http://[::1]`. No credentials, query string or fragment. A trailing `/` is dropped; a path prefix is kept (`https://example.com/muxpay`) |
| `timeoutMs` | `number` | `10000` | Per **attempt**, a whole number from 1 to 600000. A call that retries can take longer in total |
| `maxRetries` | `number` | `2` | Retries after the first attempt, a whole number from 0 to 10. `0` turns retrying off |
| `fetch` | `(input: string, init: RequestInit) => Promise<Response>` | global `fetch` | Replace it for tests, a proxy or a custom agent |
| `dangerouslyAllowBrowser` | `boolean` | `false` | Silences the [browser warning](#running-in-a-browser) |
| `warn` | `(message: string) => void` | `console.warn` | Where the browser warning goes |

The API key is a server secret. Read it from your secret store or an environment variable; never write it in source, and never log the options object.

```ts
// Throws at construction, before any request:
new MuxPay({ baseUrl: "http://api.example.com", apiKey }); // MuxPayError: baseUrl must use https; plain http is allowed only for localhost.
new MuxPay({ baseUrl: "https://api.example.com", apiKey: "" }); // MuxPayError: apiKey is required: …
new MuxPay({ baseUrl: "https://api.example.com", apiKey, maxRetries: 11 }); // MuxPayError: maxRetries must be a whole number from 0 to 10.
```

## What one call does

Every call goes through `muxpay.http`, the SDK's HTTP layer, in this order:

1. **Builds the request.** The URL is `<baseUrl>/v1<path>`; query values that are `undefined` are left out. A body is sent as JSON.
2. **Adds the headers.** `Accept: application/json`, `Authorization`, an `X-Request-Id` (a UUID made for this call), `Content-Type` when there is a body, and an `Idempotency-Key` on a call that changes something.
3. **Sends it with a timeout.** If no response arrives within `timeoutMs`, the attempt is aborted and counts as a connection failure with `timedOut: true`.
4. **Reads the answer.** A `2xx` with a JSON body returns the parsed body. A `204`, or an empty body, returns `undefined`. A body that is not JSON on a `2xx` throws a `MuxPayError`. Any other status throws a [typed API error](errors.md).
5. **Retries** where it is safe, then returns or throws.

`X-Request-Id` is the same on every retry of one call. When the API answers, it sends its own `X-Request-Id`, and that is what `error.requestId` holds: quote it when you ask for help, because it finds the request in the API's logs.

## Timeouts

`timeoutMs` bounds one attempt, not the whole call. With the defaults (10 s, 2 retries) a call that always times out takes up to about 30 s plus the waits between attempts. If you need a hard ceiling on a call, race it against a timer of your own, or lower `maxRetries`.

The SDK has no per-call `AbortSignal` yet. To cancel a call, stop waiting for it; the attempt in flight finishes or times out on its own.

## Retries

The SDK retries a call when it failed in a way that may pass, and only when repeating it cannot do harm.

| Failure | Retried? |
|---|---|
| Network error (no response) | Yes, if the call is **repeatable** (see below) |
| Timeout | Yes, if repeatable |
| `5xx` | Yes, if repeatable |
| `429 Too Many Requests` | **Always**: the API refused the call before running it |
| Any other `4xx` | Never. The request is wrong; sending it again will not change that |
| A `2xx` whose body is not JSON | Never |

A call is **repeatable** when it is a `GET`, or when it carries an `Idempotency-Key`. The reason: after a network error or a timeout, the first attempt may already have run. Repeating a `GET` is harmless, and repeating a call with an idempotency key is harmless because the API recognises the key and answers with the first result instead of running it again. A call that changes something and has **no** key (see `idempotencyKey: false` below) is retried only after a `429`.

**The wait between attempts** grows exponentially with jitter: a random wait between half and all of `500 ms × 2^retry`, capped at 8 s.

| Retry | Waits |
|---|---|
| 1st | 250 to 500 ms |
| 2nd | 500 to 1000 ms |
| 3rd | 1 to 2 s |
| 4th | 2 to 4 s |
| 5th and later | 4 to 8 s |

When the API sends `Retry-After` (seconds or an HTTP date), the SDK waits that long instead. If it asks for more than **60 seconds**, the SDK does not wait: it throws the `RateLimitError` at once, with `retryAfter` in seconds, so your code decides what to do.

After the last retry, the error of the last attempt is thrown.

## Idempotency

A call with `POST`, `PATCH`, `PUT` or `DELETE` carries an `Idempotency-Key`: a UUID the SDK makes, **reused on every retry** of that call. The API stores the first successful response under the key for 24 hours and answers a repeat with that same response (header `Idempotent-Replayed: true`) without running it again. So a retry after a lost response cannot create two customers.

Pass your own key when a **later** call, possibly from another process, must be recognised as the same operation. A key is 1 to 255 visible ASCII characters.

```ts
const orderId = "1042";
await muxpay.customers.create(
  { externalId: `order-${orderId}`, name: `Order ${orderId}` },
  { idempotencyKey: `create-customer-order-${orderId}` },
);
```

What the API does with a key:

| Situation | Result |
|---|---|
| First request with the key | Runs; a `2xx` is stored |
| Same key, same method, path and body | The stored response again. Nothing runs |
| Same key, a different method, path or body | `422`, code `idempotency_key_reuse` |
| Same key while the first request is still running | `409`, code `conflict`. Try again shortly |
| The first request failed | Nothing is stored; the key is free and the retry runs |
| 24 hours later | The key is forgotten; the next request runs as new |

Mind the `409` case: if an attempt times out while the server is still working on it, the SDK's retry uses the same key and can meet that `409` (a `ConflictError`) although the first attempt may still succeed. When you must find out what happened, read the resource afterwards instead of repeating the write.

### Calls that refuse the key

Three routes **refuse** an `Idempotency-Key` with `400`, because their response carries a secret that is shown only once and a stored copy would keep it for 24 hours: `webhookEndpoints.create`, `webhookEndpoints.rotateSecret` and `apiKeys.create`. The SDK sends no key on them (`idempotencyKey: false`), and so retries them **only after a `429`**: after a timeout the first attempt may have created an endpoint or a key, and repeating the call could create a second one. If one of these calls fails with a connection error, list the resource before trying again.

For the same reason, a call you make through `muxpay.http.request` to such a route needs `idempotencyKey: false`.

## Custom `fetch`

`fetch` is the only way the SDK reaches the network, so it is the one place for a proxy, a custom TLS agent, logging, tracing or a test double. It receives the final URL and a `RequestInit` (with `signal`, `headers`, `method` and `body`) and must return a `Response`.

```ts
const muxpay = new MuxPay({
  baseUrl: "https://api.example.com",
  apiKey,
  fetch: async (input, init) => {
    const started = Date.now();
    const response = await fetch(input, init);
    console.log(init.method, new URL(input).pathname, response.status, `${Date.now() - started} ms`);
    return response;
  },
});
```

The `Authorization` header is in `init.headers`: do not log it. The SDK calls your function as a plain function, never as a method of the client, so it also works with a browser's `fetch`.

## Running in a browser

The API key is a **secret**. In a page, anyone can read it. The SDK detects a browser (a global `window` and `document`) and warns once per client, with this text:

> MuxPay SDK: running in a browser exposes the API key to anyone who opens the page. Call the API from your server, or pass dangerouslyAllowBrowser: true if the key is meant to be public.

The right fix is to call the API from your server. Pass `dangerouslyAllowBrowser: true` only when the key really is meant to be public, for example a `read`-only key for a public demo, and never one with `write` or `admin`. `warn` changes where the message goes:

```ts
new MuxPay({ baseUrl, apiKey, warn: (message) => logger.warn(message) });
```

The root entry point loads in a browser. `@muxpay/sdk/webhooks` does not (it uses `node:crypto`), and neither does a webhook receiver make sense there.

## The raw HTTP layer

`muxpay.http` is the client every resource uses. Use it for a route the SDK has no method for. It keeps the authentication, retries, idempotency and typed errors.

```ts
import type { VaultBalances } from "@muxpay/sdk";

const report = await muxpay.http.request<VaultBalances>({ method: "GET", path: `/vaults/${vaultId}/balances` });
```

| Field | Meaning |
|---|---|
| `method` | `GET`, `POST`, `PATCH`, `PUT` or `DELETE` |
| `path` | Starts with `/` and is **relative to `/v1`**: `/customers`, not `/v1/customers` |
| `query` | An object of strings, numbers and booleans; `undefined` values are skipped |
| `body` | Any value that serialises to JSON |
| `idempotencyKey` | A key of your own, or `false` to send none (see [above](#calls-that-refuse-the-key)). Ignored on a `GET` |

The type parameter is a promise from you about the shape: `http.request<T>` does not validate the response. Encode a path segment you got from outside with `encodeURIComponent`, as the resource methods do. [Recipes](recipes.md) has each route that has no method.

## Runtimes

The SDK uses only `fetch`, `AbortController`, `setTimeout` and `crypto.randomUUID`, so it runs where they exist: Node 24, and other runtimes with the same globals. `@muxpay/sdk/webhooks` also needs `node:crypto` and `Buffer`. The tested runtime is Node 24.
