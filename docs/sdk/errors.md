# Errors

Status: **Implemented** (K-01, K-02). What the SDK throws, what each error carries and how to handle it. Rules of thumb: catch `MuxPayError` for anything the SDK raises, catch a subclass for one kind of failure, and **switch on `error.code`, never on `error.message`**. Messages are for people and can change; codes are stable.

## The hierarchy

```
MuxPayError                          anything the SDK raises
├── MuxPayApiError                   the API answered with an error status
│   ├── AuthenticationError          401
│   ├── PermissionError              403
│   ├── NotFoundError                404
│   ├── ConflictError                409
│   ├── ValidationError              code validation_failed (400), and every 422
│   └── RateLimitError               429, with retryAfter
├── MuxPayConnectionError            no response: network failure or timeout
├── MuxPaySignatureError             a webhook did not verify (@muxpay/sdk/webhooks)
│   └── MuxPayWebhookEventError      a signed body that is not an event (separate class, same base)
└── SacTransferError                 the sender helper refused its input (@muxpay/sdk/stellar)
```

`MuxPayWebhookEventError` extends `MuxPayError`, not `MuxPaySignatureError`: the signature was good, the body was not an event. All classes set `name` to their class name, so `error.name` is safe in logs. Import them from the entry point that exports them: the API errors from `@muxpay/sdk`, the webhook ones from `@muxpay/sdk/webhooks`, `SacTransferError` from `@muxpay/sdk/stellar`. `MuxPaySignatureError` is exported from both the root and `/webhooks`.

An error that does not extend `MuxPayError` is a bug in your code or the SDK, not a failure of the call: let it surface. Two exceptions are deliberate: the `RangeError` that `verifyWebhook` throws for an invalid `toleranceSeconds` or `now`, and a plain `TypeError` from your own `fetch`.

## `MuxPayApiError` and its subclasses

Thrown when the API answers with a status outside `2xx`.

| Property | Type | Meaning |
|---|---|---|
| `status` | `number` | The HTTP status |
| `code` | `ApiErrorCode` | The API's stable error code. Without a problem body, it is derived from the status as the API does |
| `message` | `string` | The problem's `detail`, else its `title`, else a generic line. For people |
| `requestId` | `string \| undefined` | The API's `X-Request-Id`. Quote it when you ask for help |
| `problem` | `ProblemDetails \| undefined` | The whole RFC 9457 body: `type`, `title`, `status`, `detail`, `code`, `requestId` and, for validation, `errors` |

`RateLimitError` adds `retryAfter: number | undefined`, in **seconds**.

### Which class for which response

| Response | Class | Typical `code` |
|---|---|---|
| `400` with `validation_failed` | `ValidationError` | `validation_failed`, with `problem.errors` |
| `400` without it (malformed JSON, a bad cursor) | `MuxPayApiError` | `bad_request` |
| `401` | `AuthenticationError` | `unauthorized` |
| `403` | `PermissionError` | `forbidden` |
| `404` | `NotFoundError` | `not_found` |
| `409` | `ConflictError` | `conflict` |
| `413`, `415` | `MuxPayApiError` | `payload_too_large`, `unsupported_media_type` |
| `422` | `ValidationError` | `vault_not_verified`, `asset_not_supported`, `idempotency_key_reuse` |
| `429` | `RateLimitError` | `rate_limited` |
| `500` | `MuxPayApiError` | `internal_error` |
| `503` | `MuxPayApiError` | `service_unavailable` |

Note the `422` row: a `ValidationError` is **any** `422` as well as a `validation_failed`. A vault that is not verified is a `ValidationError` with `code: "vault_not_verified"`. So test the class for "the request was refused", and the `code` for "why".

### The codes

| `code` | Status | Meaning | What to do |
|---|---|---|---|
| `validation_failed` | 400 | The body, query, path or a header is invalid | Fix the request. `problem.errors` lists each field: `{ path, code, message }` |
| `bad_request` | 400 | Malformed JSON, or an invalid cursor | Fix the request; do not reuse a cursor you built |
| `unauthorized` | 401 | The key is missing, wrong, revoked or expired | Check the key. Do not retry |
| `forbidden` | 403 | The key lacks the scope this call needs | Use a key with the scope (see the [reference](api-reference.md)) |
| `not_found` | 404 | No such record, **or it belongs to another tenant** (the API does not say which) | Check the id |
| `conflict` | 409 | A duplicate `externalId`; a call with the same idempotency key still running; a vault out of mux ids; a disabled endpoint or vault; a correction on the wrong state | Read the message; often read the resource and decide |
| `payload_too_large` | 413 | The body is too big | Send less |
| `unsupported_media_type` | 415 | The body was not JSON | Only happens through a custom `fetch` |
| `idempotency_key_reuse` | 422 | The key was used before with another method, path or body | Use a new key for a new operation |
| `vault_not_verified` | 422 | The vault is not `verified` (or its Wasm hash is not allowed) | Ask the operator; see [troubleshooting](troubleshooting.md#vault_not_verified) |
| `asset_not_supported` | 422 | Not a SAC, no contract, or the asset is on another network than the vault | Check the contract id and the network |
| `rate_limited` | 429 | Too many requests | Wait `retryAfter` seconds (the SDK already retried) |
| `internal_error` | 500 | A fault on the API's side | Retry later; report the `requestId` |
| `service_unavailable` | 503 | The API cannot reach what it needs (its database, or the Stellar node) | Retry later |

The codes are the `API_ERROR_CODES` constant of `@muxpay/shared`; a test in the API keeps both lists equal.

### Field errors

```ts
import { ValidationError } from "@muxpay/sdk";

try {
  await muxpay.customers.create({ name: "" });
} catch (error) {
  if (error instanceof ValidationError && error.code === "validation_failed") {
    for (const field of error.problem?.errors ?? []) {
      console.log(field.path, field.code, field.message); // e.g. "name too_small …"
    }
  }
}
```

## `MuxPayConnectionError`

No answer arrived: the network failed, the name did not resolve, the connection dropped, or the request timed out.

| Property | Meaning |
|---|---|
| `timedOut` | `true` when `timeoutMs` ran out |
| `cause` | The error `fetch` threw, for your logs. Do not show it to a user: it can name your network |

The SDK has already retried it (where [repeatable](configuration.md#retries)) when you see it. After a connection error on a call that **changes something**, the first attempt may have run: do not assume it did not. With the generated idempotency key, repeating the call is safe, but only inside the same SDK call. Across calls, use your own `idempotencyKey` or read the resource first.

## `MuxPaySignatureError`

A webhook did not verify. Its `code` is one of:

| `code` | Cause |
|---|---|
| `raw_body_required` | You passed something that is not a string or bytes: a parsed object, usually. Pass the body exactly as it arrived |
| `invalid_secret` | The secret is empty or not a string |
| `malformed_header` | The `MuxPay-Signature` header is missing, too long, or not `t=…,v1=…` |
| `timestamp_out_of_tolerance` | The signature time is more than 300 seconds from now: a replay, or a clock that is wrong on your side |
| `no_matching_signature` | No `v1` matches this body and secret: the wrong secret, or the body was changed |

Respond `400` to these. See [webhooks](webhooks.md#verifying-a-delivery). The message never contains the body, the secret or a signature.

`MuxPayWebhookEventError` is thrown by `verifyWebhook` (not by `verifyWebhookSignature`) when the signature is good and the body is not an event of the [catalog](webhooks.md#events): not UTF-8 JSON, missing `id`, `type` or `data`, or a type the SDK does not know.

## `SacTransferError`

Thrown by `buildSacTransfer` before anything is built. Its `code` is one of `invalid_input`, `invalid_source_account`, `invalid_sequence`, `invalid_destination`, `invalid_asset`, `invalid_amount`, `invalid_network_passphrase`, `invalid_fee`, `invalid_timeout` and `invalid_transaction`. A message never repeats the rejected input, so a secret key passed by mistake is not echoed. See the [sender helper](stellar.md#errors).

## Patterns

Handle the specific, let the rest rise:

```ts
import { MuxPayApiError, MuxPayConnectionError, MuxPayError, NotFoundError, RateLimitError } from "@muxpay/sdk";
import type { Payment } from "@muxpay/sdk";

export async function findPayment(id: string): Promise<Payment | null> {
  try {
    return await muxpay.payments.get(id);
  } catch (error) {
    if (error instanceof NotFoundError) return null; // an expected "no"
    if (error instanceof RateLimitError) throw new TryAgainLater(error.retryAfter ?? 60);
    if (error instanceof MuxPayConnectionError) throw new TryAgainLater(30); // the SDK already retried
    if (error instanceof MuxPayApiError) logger.error({ name: error.name, code: error.code, status: error.status, requestId: error.requestId });
    else if (error instanceof MuxPayError) logger.error({ name: error.name });
    throw error;
  }
}
```

Use `code` when one class covers several causes:

```ts
import { ConflictError } from "@muxpay/sdk";

try {
  await muxpay.customers.create({ externalId });
} catch (error) {
  if (!(error instanceof ConflictError)) throw error;
  // 409 conflict: this externalId exists, or the same idempotency key is still running. Read it:
  const existing = await findCustomerByExternalId(externalId); // see recipes
  if (existing === undefined) throw error; // it is the second case: try again shortly
}
```

Do not log `error.problem` blindly at a high level in a multi-tenant app: it can quote a field you sent. `code`, `status` and `requestId` are always safe.

### Never put these in a log or a message

The API key, a webhook secret (`whsec_…`), a created `key` (`mpk_…`), a request body of a webhook, or the `Authorization` header of a request. The SDK's own errors never contain them; an error you build from the request might.
