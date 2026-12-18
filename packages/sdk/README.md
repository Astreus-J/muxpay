# @muxpay/sdk

Status: **In progress** (K-01 package scaffold and typed errors).

TypeScript client SDK with typed errors, retries, idempotency keys and webhook verification. See [SDK architecture](../../docs/architecture/sdk-architecture.md).

## Package

- Dual build: `npm run build -w @muxpay/sdk` writes ES modules to `dist/esm` and CommonJS to `dist/cjs` (marked `"type": "commonjs"`), each with `.d.ts`. The `exports` map serves `import` and `require` from the right one.
- **No runtime dependencies** (ADR-0009): only the platform's `fetch` and `crypto`. The API and webhook types are re-exported from `@muxpay/shared` as types only and erased at build time. `@muxpay/shared` is a dev dependency: the package is consumed from the workspace until it is published (Q-02), when the declarations will be bundled.
- Samples: `examples/esm.mjs` and `examples/cjs.cjs` import the built package by name; `src/package.test.ts` runs them.

## Errors

```
MuxPayError
├── MuxPayApiError            status, code, requestId, problem (RFC 9457 body)
│   ├── AuthenticationError 401   PermissionError 403   NotFoundError 404   ConflictError 409
│   ├── ValidationError (code validation_failed, any status)   RateLimitError 429 with retryAfter
├── MuxPayConnectionError     no response: network failure or timeout (timedOut)
└── MuxPaySignatureError      webhook verification failure, with a stable code
```

`apiErrorFor({ status, problem, requestId, retryAfter })` returns the most specific class. `code` is one of the API's stable codes (`API_ERROR_CODES` in `@muxpay/shared`); without a problem body it is derived from the status as the API does. Switch on `code`, never on the message.

Related issues: K-01..K-07
