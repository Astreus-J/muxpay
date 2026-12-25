# API Reference (draft)

Status: **implemented for the routes below**. Implemented so far: customers (B-04, `POST`, `GET`, `PATCH`, list), destinations (B-06: `POST`, `GET`, list), assets and vaults (B-05, below), the payment reads (B-07: `GET /v1/payments`, `GET /v1/payments/{id}`, `GET /v1/customers/{id}/balances`), `GET /v1/vaults/{id}/balances` (I-04), webhook endpoint management, webhook secret rotation (W-08), the delivery log (`GET /v1/webhook-deliveries`, W-06) and manual redelivery (`POST /v1/webhook-deliveries/{id}/redeliver`, W-07). The authoritative contract is the generated OpenAPI document served at `/v1/openapi.json`, with a committed snapshot at [`docs/api/openapi.json`](openapi.json).

Base path `/v1`. Auth: `Authorization: Bearer <api key>`. JSON. Amounts and ids that exceed 53 bits are **strings**. Errors are `application/problem+json`.

## Resources and endpoints (MVP)

| Method | Path | Purpose | Pri |
|---|---|---|---|
| POST | `/v1/customers` | Create customer `{ externalId?, name?, metadata? }` | P0 |
| GET | `/v1/customers` / `/v1/customers/{id}` | List (cursor) / read | P0 |
| PATCH | `/v1/customers/{id}` | Update | P0 |
| POST | `/v1/assets` | Register SAC asset `{ network, sacContractId }` | P0 |
| GET | `/v1/assets` | List | P0 |
| POST | `/v1/vaults` | Register vault `{ network, contractId }` (verifies Wasm hash) | P0 |
| GET | `/v1/vaults` / `/v1/vaults/{id}` | List / read | P0 |
| POST | `/v1/vaults/{id}/assets` | Enable asset on vault | P0 |
| POST | `/v1/destinations` | `{ customerId, vaultId, label? }` → `{ id, customerId, vaultId, muxId, wAddress, label, createdAt }` (Idempotency-Key). `muxId` is a string. The vault must be verified (`422 vault_not_verified`); a vault out of ids answers `409 conflict` | P0 (done) |
| GET | `/v1/destinations` / `/v1/destinations/{id}` | List (cursor; `customerId` and `vaultId` filters) / read | P0 (done) |
| GET | `/v1/payments` | Filters: `customerId`, `status`, `assetId`, `vaultId`, `from`, `to`; cursor pagination | P0 (done) |
| GET | `/v1/payments/{id}` | Read, with chain evidence (`txHash`, `ledger`, `eventId`) | P0 (done) |
| GET | `/v1/payments/{id}/postings` | The ledger journals that book the payment (its own, then a reversal's or an adjustment's) with every posting: account, asset and a signed amount (positive debits the account, negative credits it; each journal adds up to zero). `read` scope. `404` for an unknown or another tenant's payment | P2 (done, D-05) |
| GET | `/v1/customers/{id}/balances` | Attributed balance per asset | P0 (done) |
| GET | `/v1/vaults/{id}/balances` | What the vault holds per asset, with the unattributed part apart | P0 (done) |
| POST | `/v1/webhook-endpoints` | Register `{ url, events[] }` → returns secret once | P0 |
| GET | `/v1/webhook-endpoints` | List | P0 |
| DELETE | `/v1/webhook-endpoints/{id}` | Disable (idempotent; the row stays for the delivery log) | P0 |
| POST | `/v1/webhook-endpoints/{id}/rotate-secret` | Rotate the signing secret: new secret returned once, old one signed alongside until `previousSecretExpiresAt` | P2 (done) |
| GET | `/v1/webhook-deliveries` | Delivery log with attempts; filters `endpointId`, `status`; cursor pagination | P1 (done) |
| POST | `/v1/payments/{id}/reversal` | `{ reason }` → the payment, `reversed`. Admin, strict rate limit, audited (Idempotency-Key). `409` when already reversed | P2 (done) |
| POST | `/v1/payments/{id}/assignment` | `{ customerId, reason }` → the payment, now `confirmed` with that customer. Only an `unattributed` payment. Admin, strict rate limit, audited (Idempotency-Key) | P3 (done) |
| POST | `/v1/adjustments` | `{ vaultId, assetId, customerId, amount, direction, reason }` → `201` the adjustment. Admin, strict rate limit, audited (Idempotency-Key) | P2 (done) |
| POST | `/v1/webhook-deliveries/{id}/redeliver` | Queue a manual redelivery of a failed or delivered event (same event id; strict rate limit) | P2 (done) |
| POST | `/v1/reconciliations` | Run reconciliation `{ vaultId, assetId }` → `{ status, onChainBalance, subledgerBalance, difference, indexedLedger, chainLedger, lagLedgers, causes, … }` (Idempotency-Key, strict rate limit). See *Reconciliation* below | P1 (done) |
| GET | `/v1/api-keys/current` | The calling key's `{ id, scopes }` (never the secret, prefix or tenant); any key with `read`. The dashboard uses it to warn about a key that can write | P1 (done) |
| GET | `/v1/api-keys` | The tenant's keys, oldest first, revoked and expired included: `id`, public `prefix`, `scopes`, `status` (`active`, `revoked`, `expired`), dates. Never the key or its hash. Admin, strict rate limit | P2 (done, D-06) |
| POST | `/v1/api-keys` | `{ scopes, expiresInDays? }` (1 to 365 days; omit for no end) → `201` the key **once** (`key`), `Cache-Control: no-store`. Admin, strict rate limit, audited. Refuses `Idempotency-Key` (a stored response would keep the key) | P2 (done, D-06) |
| DELETE | `/v1/api-keys/{id}` | Revoke at once; idempotent (a second call writes nothing). `409` for the key making the request (it cannot cut off its own session); `404` for an unknown or another tenant's key. Admin, strict rate limit, audited | P2 (done, D-06) |
| GET | `/health/live`, `/health/ready` | Probes (unversioned); readiness also reports the indexer's lag, informationally | P0 |

The four `/v1/webhook-endpoints` routes also need the `admin` scope (and `write`, so a `read`+`admin` key can only list) and share the strict rate limit (10 per minute per key). Rotating a secret answers `200` with the new `secret` and `previousSecretExpiresAt` (null when the overlap is 0), or `409 conflict` when the endpoint is disabled; the old secret stays valid during the overlap window (`WEBHOOK_SECRET_ROTATION_OVERLAP_SECONDS`, default 24 h).

## Payment object (shape)

```json
{
  "id": "0192f1c0-…",
  "status": "confirmed",
  "customerId": "0192f1b8-…",
  "destinationId": "0192f1bd-…",
  "vaultId": "0192f1a1-…",
  "assetId": "0192f19e-…",
  "amount": "250000000",
  "from": "G…",
  "txHash": "…",
  "ledger": 6306900,
  "eventId": "0027088…-0000000001",
  "occurredAt": "2026-12-20T14:03:11Z"
}
```

`amount` is base units as a decimal string. `customerId` and `destinationId` are `null` while a payment is `unattributed`; `from` is `null` for a mint.

`GET /v1/payments` takes `status` (`confirmed`, `unattributed`, `reversed`), `customerId`, `assetId`, `vaultId` and a time range on `occurredAt`: `from` inclusive, `to` exclusive, ISO 8601 with a time (a `Z` or an offset), `from` before `to`. Filters combine with AND and keep working across pages. Payments come oldest first, by id.

`GET /v1/customers/{id}/balances` answers `{ "customerId": "…", "balances": [{ "assetId": "…", "amount": "350" }] }`: one entry per asset the customer has been credited in, read from the ledger postings (not recomputed from payments). Unattributed payments belong to no customer and are not in it. An unknown or another tenant's customer answers 404.

`GET /v1/vaults/{id}/balances` answers `{ "vaultId": "…", "assets": [{ "assetId": "…", "total": "650", "attributed": "500", "unattributed": "150", "owedBack": "0", "outflows": "0" }] }`, from the ledger postings. `total` is what the subledger says the vault holds, after what left it; `unattributed` is the part that arrived without a mux id or with an id nobody owns (it waits for an owner and is in no customer's balance); `attributed` is what customers were credited; `owedBack` is the total that reversals (P-05) moved out of customers' and the unattributed balances to be paid back: credited to no one, and not reduced when a refund is booked (the refund lowers `total` and adds to `outflows`); `outflows` is what left the vault with no customer behind it (a `withdraw` or `sweep`, a burn, an issuer's clawback), so `total = attributed + unattributed + owedBack - outflows`. `total` is below zero when more left than the subledger saw arrive, for example funds that were in the vault before it was registered (it is the only figure that can be negative). Transfers that cannot be attributed are never dropped: they are `GET /v1/payments?status=unattributed`, with no `customerId`, and count in `total`. An unknown or another tenant's vault answers 404.

## Manual corrections (P-05)

The books are never edited: a correction is a new journal, so the history stays and the balances move by the compensating amount. Both calls need the `admin` scope on top of `write`, take the strict rate limit, honour `Idempotency-Key` and write an audit row (`payment.reversed`, `ledger.adjusted`) with the key, the address and the **reason**, in the same transaction as the change.

| Call | What it does | Answers |
|---|---|---|
| `POST /v1/payments/{id}/reversal` `{ reason }` | Reverses a `confirmed` or `unattributed` payment. The payment becomes `reversed` (final); a `reversal` journal takes the amount out of the account that holds it (the customer's balance or the unattributed pool) and into the vault's `reversal_payable` account, what is owed back to the payer. The payment journal stays, and the **vault holdings do not move**, because the money is still in the vault; a `payment.reversed` webhook is queued in the same transaction. | `200` the payment, `404` unknown or another tenant's, `409` already reversed or the account that holds the payment no longer has the amount, `400` no reason |
| `POST /v1/payments/{id}/assignment` `{ customerId, reason }` | Gives an `unattributed` payment to a customer (P-07), for money that arrived without a known destination and whose payer is now known. The payment becomes `confirmed` with the customer and **no destination**; an `adjustment` journal moves the amount from the vault's unattributed pool to the customer (the vault holdings do not move); a `payment.confirmed` webhook is queued (its `destinationId` is `null`); the audit row `payment.assigned` carries the reason, the customer and the journal. The payment journal is not edited. | `200` the payment, `404` unknown or another tenant's payment or customer, `409` the payment is not `unattributed` or the pool no longer holds the amount, `400` no reason |
| `POST /v1/adjustments` `{ vaultId, assetId, customerId, amount, direction, reason }` | Moves `amount` between the vault's unattributed pool and one customer: `credit_customer` takes from the pool, `debit_customer` gives back. The vault holdings do not change, because no money entered or left the vault; only whose it is. This is also what assigning an unattributed payment will use (P-07). | `201` `{ id, … }` (`id` is the journal), `404` for another tenant's customer or vault or an asset the vault does not hold, `409` when the giving account holds less than `amount`, `400` |

A reversal does not move anything on chain, so it leaves the vault holdings alone and reconciliation (P-04) keeps agreeing with the chain. When the refund is sent on chain, the indexer books it as a vault outflow (I-09), which lowers the holdings once. The `reversal_payable` balance (`owedBack` in the vault balances) is what is still owed back; it is not cleared when the refund is booked. The accounts a correction takes from are locked, so two corrections never overdraw one: the second one waits and then sees what the first left.

## Assets and vaults (B-05)

A tenant registers what it wants followed in three steps: the asset, the vault, then the asset on the vault. Only then does the indexer follow the asset's transfers into that vault. Registering **reads the chain**: nothing about a contract is taken from the request.

| Call | What it does | Answers |
|---|---|---|
| `POST /v1/assets` `{ network, sacContractId }` | Registers a Stellar Asset Contract. Its code, issuer and decimals are read from the contract's own storage (`XLM` and no issuer for the native asset). Assets belong to no tenant: they are the chain's, so a second registration of the same SAC, by anyone, answers with the first and writes nothing. | `201` new, `200` known, `422 asset_not_supported` when the address has no contract, is not a SAC or cannot be read, `503 service_unavailable` when the node cannot be reached |
| `POST /v1/vaults` `{ network, contractId }` | Registers a vault, `verified`, with the Wasm hash and the ledger (`registeredFromLedger`, a string) the node was at. The contract must run Wasm code whose hash is in `MUXPAY_VAULT_WASM_HASHES`; with `ALLOW_UNVERIFIED_VAULTS=true` (development only) any Wasm contract is accepted and the log says so. | `201` new, `200` when this tenant had registered it, `409 conflict` when another tenant has (the answer does not say who), `422 vault_not_verified`, `503` |
| `POST /v1/vaults/{id}/assets` `{ assetId }` | Lets the vault hold the asset. Without this the indexer ignores the asset's transfers into the vault. Enabling again, also an asset that was switched off, leaves it enabled. | `201` new, `200` already held, `404` another tenant's vault or an unknown asset, `409` vault disabled, `422 asset_not_supported` asset on another network than the vault |
| `GET /v1/assets` | The registered assets of this network, oldest first, paginated. The same for every tenant. | `200` |
| `GET /v1/vaults`, `GET /v1/vaults/{id}` | The tenant's own vaults with the assets each holds. Another tenant's id is `404`. | `200`, `404` |

`network` must be the network this deployment is configured for (`STELLAR_NETWORK`), otherwise `400 validation_failed`. The three `POST`s need the `admin` scope on top of `write`, and the two that read the chain also take the strict rate limit: a registration can be turned into node traffic, and it decides what the indexer follows and so whose books a transfer lands on. They honour `Idempotency-Key`; a replay answers with the stored response and does not ask the node again.

## Reconciliation

`POST /v1/reconciliations` `{ vaultId, assetId }` compares what the vault holds of the asset **on chain** with the subledger's `VAULT_HOLDINGS` for that vault and asset (ADR-0015), and answers `200` with:

| Field | Meaning |
|---|---|
| `status` | `matched`, `mismatch`, or `in_flight` |
| `onChainBalance`, `subledgerBalance`, `difference` | base units as strings; `difference = onChainBalance - subledgerBalance`, above zero when the chain holds more than the books |
| `indexedLedger`, `chainLedger`, `lagLedgers` | the ledger the indexer had scanned up to when the books were read, the ledger the chain was read at, and how far the chain is ahead (never negative) |
| `causes` | candidates, not proofs: `unindexed_ledger`, `unattributed`, `clawback`; empty when matched or when nothing explains it |
| `unattributedBalance`, `outflows` | the part of the books no customer owns, and what has left the vault with no customer behind it |
| `webhookQueued` | whether this run queued `reconciliation.mismatch` |

**Which ledger.** The books are read first, in one snapshot together with the ledger the indexer had reached; the chain is read after, at the node's latest ledger (a past ledger cannot be asked for). So the chain can only be ahead of the books, never behind, and both ledgers are in the answer. A chain balance is the SAC's `Balance` entry of the vault; no entry is a balance of zero.

**Tolerance for in-flight ledgers.** While the indexer is behind the chain by at most `RECONCILIATION_TOLERANCE_LEDGERS` (default 5, about 25 s) a difference is `in_flight`: it may be ledgers not applied yet, ask again in a few seconds. It queues no webhook. Two things make a difference a `mismatch` whatever the lag: a stream with a gap, and being further behind than the tolerance. A balance that matches is `matched` whatever the lag.

**Causes** (candidates read from facts the system holds):

- `unindexed_ledger`: the indexer is behind the chain, or its stream has a gap, or ledgers were given up with `accept-gap` after the vault was registered;
- `unattributed`: the chain holds more than the books, so money arrived that was never booked (before the vault was registered, or while the asset was switched off);
- `clawback`: the chain holds less than the books and the balance entry says the issuer can claw it back without a transfer the vault signs.

A `mismatch` queues one `reconciliation.mismatch` event for the tenant's active endpoints subscribed to it, once per vault, asset, chain ledger and difference: asking again for the same ledger does not announce it again. Nothing else is stored. Each run asks the node, so it counts against the strict rate limit, and an `Idempotency-Key` replay answers with the stored result without asking again. `404` for a vault that is not the caller's or an unknown asset, `422 asset_not_supported` for an asset the vault does not hold, `503` when the node cannot be reached.

## Webhook events (MVP)

| Type | When |
|---|---|
| `payment.confirmed` | Payment attributed to a customer |
| `payment.unattributed` | Transfer into a vault with no known id |
| `payment.reversed` | A payment was reversed by an administrator (P-05) |
| `reconciliation.mismatch` | A reconciliation found a difference (P-04); `data` is `{ vaultId, assetId, onChainBalance, subledgerBalance, difference, indexedLedger, chainLedger, causes }` |

Envelope: `{ "id": "evt_…", "type": "payment.confirmed", "api_version": "v1", "created_at": "…", "data": { <payment object> } }`. See [webhook-security](../security/webhook-security.md) and ADR-0012. The Zod schemas, fixtures and `parseWebhookEvent` helper are in [`@muxpay/shared`](../../packages/shared/README.md); unknown event types are rejected, and new fields are additive within `api_version: "v1"`.

`data` is the payment object above, field for field (`from` is `null` for a mint). The event is queued in the same transaction that books the payment, so a payment that exists always has its notification queued and a replay never queues a second one. An endpoint receives the events that happen after it is created, never earlier ones. Delivery is at least once, so deduplicate on the event `id`.

## Webhook delivery log

`GET /v1/webhook-deliveries` reads the caller's tenant's delivery log, oldest first by id, with cursor pagination. It needs the `read` scope. Filters `endpointId` and `status` (`pending`, `delivered`, `failed`) combine with AND and keep working across pages.

Each delivery carries its `attempts` ordered by `attemptNumber`, with `statusCode` (null when nothing answered), `durationMs` and a short `error` (null for a 2xx). Event payloads and response bodies are never stored in or returned by the log: an attempt says only how the endpoint answered, how long it took and why it failed. Foreign tenants' deliveries and attempts are invisible, even when their ids appear in the filters.

`POST /v1/webhook-deliveries/{id}/redeliver` queues one more attempt for a `failed` or `delivered` delivery and answers `202` with the updated delivery. It writes the caller's tenant's delivery row only: the `eventId`, the stored envelope and the attempt log stay the same, so the receiver sees the same `MuxPay-Event-Id` and bytes, with the next `MuxPay-Delivery-Attempt` number. The delivery becomes `pending` with `nextAttemptAt` set to now; a worker or the reconciler picks it up. A delivery already `pending` or an endpoint that is disabled answers `409` (`conflict`), because nothing would be sent. An unknown or another tenant's id answers `404` (`not_found`). The route needs the `write` scope and takes the strict rate limit (10 requests per minute per key; Redis failures answer `503`). It accepts an optional `Idempotency-Key`; a replay returns the stored `202` without queueing a second attempt. Each accepted redelivery is written to the audit trail as `webhook_delivery.redelivered`.

## OpenAPI

The spec is generated from the Nest controllers and their Zod DTOs (`apps/api/src/openapi.ts`) as OpenAPI 3.0.0 and served at `/v1/openapi.json` in every environment. The Swagger UI is mounted at `/docs` outside production only; production answers 404 there. The public, unversioned `/health/live` and `/health/ready` probes are included as operations that override the global bearer requirement.

[`docs/api/openapi.json`](openapi.json) is the committed snapshot of the generated document, kept for review and SDK contract tests. `apps/api/src/openapi.test.ts` fails when the live document differs from the snapshot, when an implemented public endpoint is missing or an operation lacks auth/response metadata, or when `/docs` is reachable in production.

- `npm run openapi:snapshot` regenerates `docs/api/openapi.json` after an intended contract change; review the diff before committing.
- `npm run openapi:lint` validates the snapshot with Redocly (`redocly.yaml`); CI runs it in the lint job.

Every `/v1` operation documents `X-Request-Id`, the common 400/401/403/429/500 `application/problem+json` responses, plus any route-specific status. `Idempotency-Key` is documented on routes that support it, and their success responses include `Idempotent-Replayed`. `POST /v1/webhook-endpoints` and `POST /v1/webhook-endpoints/{id}/rotate-secret` document `Cache-Control: no-store` on their responses.

## Conventions

Pagination: `?limit=` (1 to 100, default 20) and `?cursor=`; response `{ data: [], nextCursor: string | null }`. Lists are ordered by id, which is creation order (UUIDv7); the cursor is opaque. A repeated `externalId` answers 409 `conflict`; another tenant's id answers 404 `not_found`; `PATCH` takes `null` to clear `externalId` or `name` and replaces `metadata` as a whole. Idempotency: `Idempotency-Key` header. Request id: `X-Request-Id`. Errors: `{ type, title, status, detail, code, requestId }` with codes such as `validation_failed`, `not_found`, `unauthorized`, `rate_limited`, `idempotency_key_reuse`, `vault_not_verified`, `asset_not_supported`.

### Idempotency-Key

Send `Idempotency-Key: <value>` (1 to 255 visible ASCII characters, for example a UUID) on a `POST`, `PATCH`, `PUT` or `DELETE` to make a retry safe. The header is optional, and a `GET` ignores it. Keys belong to the tenant: two tenants can use the same value. `POST /v1/webhook-endpoints` and `POST /v1/webhook-endpoints/{id}/rotate-secret` refuse the header with `400`: their responses carry a signing secret, and a stored response would keep it in plain text for 24 hours.

| Situation | Answer |
|---|---|
| First request with the key | Runs, and a successful response (2xx) is stored |
| Same key, same method, target (path and query) and body | The stored response again, with `Idempotent-Replayed: true`; the handler does not run. Key order inside the JSON body does not matter |
| Same key, another method, target or body | `422` `idempotency_key_reuse` |
| Same key while the first request is still running | `409` `conflict`; retry shortly |
| The first request failed (any error response) | Nothing is stored and the key is free: the retry runs again |
| 24 hours after the first request | The key is forgotten and the next request runs as a new one |

A request that dies without answering leaves its key claimed; after 60 seconds a retry takes it over. A request refused by authentication, scope or key validation never claims a key.
