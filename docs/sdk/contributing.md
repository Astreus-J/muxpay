# Contributing to the SDK

Status: **Implemented**. For people who change `packages/sdk`: how to build and test it, the rules it must keep and what to update when you add something. The repository-wide rules (English, Conventional Commits, gitflow, secrets) are in [conventions](../development/conventions.md) and apply here too.

## Setup

From the repository root, with Node 24 (`.nvmrc`):

```bash
npm ci
npm run build:packages
```

`build:packages` builds `@muxpay/shared`, `@muxpay/stellar` and `@muxpay/sdk` in that order. The SDK imports types from `@muxpay/shared`, so a change there needs a rebuild before the SDK sees it.

## Layout

| Path | What it is |
|---|---|
| `packages/sdk/src/client.ts` | `MuxPay`, the class that wires the resources onto one `HttpClient` |
| `packages/sdk/src/http.ts` | `HttpClient`: auth, timeouts, retries, idempotency, error mapping |
| `packages/sdk/src/errors.ts` | The error hierarchy and `apiErrorFor` |
| `packages/sdk/src/resources/` | One file per resource, plus `pagination.ts` and `options.ts` |
| `packages/sdk/src/webhooks/` | `verifyWebhook` and friends: the `@muxpay/sdk/webhooks` entry point |
| `packages/sdk/src/stellar/` | `buildSacTransfer`: the `@muxpay/sdk/stellar` entry point |
| `packages/sdk/src/index.ts` | The root entry point: what is exported |
| `packages/sdk/examples/` | Programs that the tests run against the built package |
| `packages/shared/` | The Zod schemas and types of the API, the webhook signer and the fixtures |

Both builds come from `npm run build -w @muxpay/sdk`: ES modules in `dist/esm` and CommonJS in `dist/cjs` (a `package.json` with `"type": "commonjs"` is written there, so Node reads the right module system).

## Tests

| Command | What it runs | Needs |
|---|---|---|
| `npm test` | Every package's unit tests, mocked `fetch` | Nothing |
| `npx vitest run --project @muxpay/sdk` | Only the SDK's unit tests | Nothing |
| `npm run test:contract` | The SDK against a **real** API and database, and the API against the OpenAPI snapshot | Docker (Postgres and Redis) |
| `npm run test:testnet` | The sender helper pays one stroop to a `W…` address on Stellar testnet | A funded testnet account of your own (`MUXPAY_TESTNET_PAYER_SECRET`, never committed) |

`src/package.test.ts` runs the examples in `packages/sdk/examples` against the **built** package, as both ESM and CJS. It also checks the rules below that can be checked from the built files: no runtime dependencies, a self-contained root, and `node:crypto` only inside the webhooks entry point. Build before you run it.

Also run, before you push:

```bash
npm run typecheck
npm run lint
npm run format:check
npm run check:docs
```

## Rules the SDK keeps

- **No runtime dependencies** (ADR-0009). Do not add one to `packages/sdk/package.json` `dependencies`. The platform's `fetch` and `crypto` are the whole toolbox. `@stellar/stellar-sdk` stays an *optional peer* dependency, imported only under `src/stellar/`.
- **The root must load in a browser.** Nothing under the root import graph may import `node:*` modules. That is why `verifyWebhook` is a separate entry point.
- **Types come from `@muxpay/shared`, as types only**, erased at build time. Do not import its runtime values (Zod schemas) into the SDK's root.
- **A key or a secret never appears in an error message or a log.** The webhook tests check that the body, the secret and a signature are absent from what is thrown; keep that true for any error you add.
- **Retries are safe or absent.** A call that changes something is retried after a connection failure only when it carries an idempotency key. See [configuration](configuration.md#retries).
- **Amounts are strings or `bigint`, never `number`.**
- **Switch on `code`, not on the message**, so a message can be improved without breaking anyone.

## Adding a method to a resource

1. Add the method to the resource class in `src/resources/<name>.ts`, with a doc comment. Use `mutationOptions(options)` for a call that changes something, and `idempotencyKey: false` for a route that refuses the header.
2. Take the input and return types from `@muxpay/shared`. If the route's schema is not there yet, add it there first (the API uses the same schema, so they cannot drift).
3. Export any new type from `src/index.ts`.
4. Add a unit test in `src/resources/resources.test.ts`: the path, method, query, body, the idempotency header and an error case.
5. Add the route to the contract test (`apps/api/src/testing/sdk-contract.integration.test.ts`) so that the SDK is checked against the real API.
6. Document it in [the API reference](api-reference.md): signature, route, scope, errors and an example. Add a line to the `CHANGELOG.md` under `[Unreleased]`.

## Adding a resource

Create `src/resources/<name>.ts`, export the class from `src/resources/index.ts`, construct it in `MuxPay`'s constructor with `this.http`, and add a `readonly` property with a doc comment. Then steps 3 to 6 above, and a row in the table at the top of the [API reference](api-reference.md).

## Adding a webhook event type

The catalog is defined in `@muxpay/shared` (`WEBHOOK_EVENT_TYPES`, the Zod schemas, a fixture in `packages/shared/fixtures/webhooks`). The SDK has its own list in `src/webhooks/verify.ts` so that it can refuse a type it was not built for; it must contain the same types. Update both, the exported types in `src/webhooks/index.ts`, the receiver docs ([webhooks](webhooks.md#events)) and the API's [event table](../api/README.md#webhook-events-mvp). A new type is a change receivers must opt into: an SDK that does not know it refuses the event on purpose.

## Changing behaviour

The SDK follows the API's major version. Within `v1`, changes are additive: a new method, an optional field, a new error `code`. Do not remove or rename an exported name, change the type of a field or change when something is retried without a major version, and say it in the changelog if you must. A new `code` is safe only if callers switch on `code` with a default branch, which the docs ask them to do.

## Updating the documentation

The SDK documentation exists in two languages, with the same pages, headings, tables and code blocks in the same order: English in `docs/sdk/*.md` and Portuguese in `docs/sdk/pt-br/*.md`. Change one, change the other in the same pull request. The Portuguese is written, not translated word for word: leave code, identifiers, routes, error codes and JSON fields as they are, and keep in English the terms that developers say in English (webhook, vault, endpoint). Then run `npm run build:site`, which generates the site's pages in `apps/landing/docs` and `apps/landing/pt-br/docs`, and commit them with the change; `npm run check:site` runs in CI and fails if one is out of date or a link points nowhere.

## Pull requests

Branch `feature/<issue>-<slug>` off `develop`; title `type(sdk): description`, in English, one scope, at most 100 characters (`feat(sdk): add a vaults balances method`); link the issue (`Closes #n`). CI must be green: `audit`, `docker`, `docs-and-structure`, `lint`, `pr-title`, `sdk-contract`, `secrets`, `test` and `typecheck`. PRs into `develop` are squash-merged; `main` and the releases follow [ADR-0014](../architecture/decisions/0014-git-workflow.md).
