# Payment requests with expected amounts (spec, P-06)

Status: **Planned**. This is the spec for FR-18 and UC-07 that issue P-06 asks for. Nothing here is built, and nothing here is scheduled for the hackathon. It was written against `develop` on 2026-12-24; every statement about the code names the file, table or document it comes from.

## 1. The answer

**Is it worth copying?** Yes, as a thin layer, and not before the MVP is merged. The reasons:

- It is the one feature the closest competitor shows that MuxPay lacks: `EstebanNahuelok/Muxpay` gives a `W...` to each invoice and reconciles it as paid, partial, overpaid, expired, refunded or unmatched ([ecosystem-analysis](../research/ecosystem-analysis.md), section 4.2; read as data, its code was not run).
- MuxPay already has the hard part. A destination is a `W...` address with its own mux id on a vault; the matcher attributes every transfer to it, and the ledger books it ([database-design](database-design.md), ADR-0008, ADR-0015). A payment request needs **no change to the indexer, the matcher or the ledger**.
- It is cheap to leave out and cheap to add later: one new table, a few routes and one webhook event.

**The design in one sentence:** a payment request is a destination that carries an expected amount, and its settlement state (`open`, `partial`, `paid`, `overpaid`, `expired`, `cancelled`) is **derived** from the payments that landed on that destination, never stored.

## 2. What exists today (facts the design depends on)

| Fact | Source |
|---|---|
| A destination is `(customer, vault, mux id, W address)`; `UNIQUE(vault_id, mux_id)`; its identity columns cannot be changed after insert | `destinations` in [database-design](database-design.md); trigger in the destinations migration |
| Many payments can land on one destination; each payment names its `destination_id` (null when unattributed or assigned by hand) | `payments` table; `paymentSchema` in `apps/api/src/payments/payment.dto.ts` |
| A payment has `amount` in base units, an `asset_id` that its vault holds, and a status `confirmed`, `unattributed` or `reversed`; `reversed` is final | `payment-status.ts`, ADR-0015 |
| `payments` has indexes on `(vault_id, status)` and `(tenant_id, customer_id)` and **none on `destination_id`** | `20261219100000_payments/migration.sql` |
| `GET /v1/payments` filters by customer, status, asset, vault and time, **not by destination** | `listPaymentsQuerySchema` |
| Payment webhook types today: `payment.confirmed` (also sent by a manual assignment), `payment.unattributed` and `payment.reversed`. The outbox forces `payment_id` to be set exactly for types that start with `payment.`, and a payment event's dedupe key to be `<type>:<payment id>` | `webhook_events_payment_link` and `webhook_events_payment_dedupe` in the outbox migration |
| A manual assignment (P-07) gives an unattributed payment to a customer and leaves `destination_id` null | [api README](../api/README.md), `POST /v1/payments/{id}/assignment` |
| Mux ids come from a per-vault counter and are never reused; id 0 never matches | `allocate_mux_id`, [database-design](database-design.md) |

## 3. Design

### 3.1 One destination per request

A request owns a destination of its own. The chain tells MuxPay only the `(vault, mux id)` the money went to, so two requests sharing one destination could not be told apart. A `W...` per invoice is also how the competitor works. The price is one mux id per request; the counter is a `u64`, so this is not a limit anyone will meet.

A request created on an **existing** destination (a customer's permanent address) is refused in this design. It would need a reference from the payer, and a `W...` address carries none (ADR-0008).

### 3.2 Table

`payment_requests` (new; tenant-scoped with row-level security and composite foreign keys like its neighbours, ADR-0016):

| Column | Notes |
|---|---|
| `id`, `tenant_id`, `created_at` | |
| `destination_id` | `UNIQUE`; composite FK `(tenant_id, destination_id)`; the destination's customer and vault are the request's |
| `asset_id` | Must be an asset of the destination's vault (the `payments` table already enforces `(vault_id, asset_id)`) |
| `expected_amount numeric(39,0)` | `CHECK` from 1 to the i128 maximum, like `payments.amount` |
| `reference text` null | The tenant's invoice number; `UNIQUE(tenant_id, reference)`; 1 to 200 characters, no NUL |
| `expires_at timestamptz` null | Must be in the future when the request is created |
| `cancelled_at timestamptz` null | Set once; there is no way back |

The expected amount, asset, destination and reference are **immutable** (trigger, like the destination's identity). To change an amount, cancel the request and open another. This keeps every webhook and every receipt true for ever.

### 3.3 Settlement state is derived

```
received = sum(amount) of the payments with
             destination_id = the request's destination
             and asset_id   = the request's asset
             and status     = 'confirmed'
```

| Order | Condition | `status` |
|---|---|---|
| 1 | `cancelled_at` is set | `cancelled` |
| 2 | `received > expected` | `overpaid` |
| 3 | `received = expected` | `paid` |
| 4 | `expires_at` is set and has passed | `expired` |
| 5 | `received > 0` | `partial` |
| 6 | otherwise | `open` |

Rules that follow:

- **Money wins over time.** A request that is fully paid after it expired reads `paid`: the money is there, and MuxPay never refuses a transfer that already happened. An expired request that is short of the amount reads `expired`, and `received` still says how much came.
- **A reversed payment leaves the sum** (P-05). A `paid` request can fall back to `partial` or `open`.
- **Payments in another asset do not count.** They stay on the customer's balance and in the payment list.
- **An assigned payment does not count** (P-07): its `destination_id` is null, so it cannot be tied to a request. Assigning to a request is out of this design.
- **State is not stored.** The books already hold the truth in `payments` and the journals (one journal per payment, LEDGER-05). A stored state would be a second place to be wrong. The cost is an aggregate per read; section 3.6 covers it.
- **No tolerance for dust.** A sender who pays 99.99 of 100 has a `partial` request. A tolerance would be a product decision, and it is listed in section 6.
- **No automatic refund of an overpayment.** MuxPay does not hold keys (ADR-0013). The overpaid amount is `received - expected`, reported in the response; returning it is the tenant's business, and for the operator a sweep or a manual correction (P-05).

### 3.4 API

All under `/v1`, tenant-scoped, errors in the existing problem+json shape.

| Route | Scope | Behavior |
|---|---|---|
| `POST /payment-requests` `{ customerId, vaultId, assetId, expectedAmount, expiresAt?, reference? }` | `write` | Creates the destination and the request in **one transaction**; `Idempotency-Key` honoured; `201` with the request. A repeated `reference` is `409`; a customer, vault or asset of another tenant is `404`, like destinations today |
| `GET /payment-requests` | `read` | Page with `customerId`, `vaultId`, `reference` filters. **No filter by derived `status` in v1** (it would be an aggregate over every row; section 3.6) |
| `GET /payment-requests/{id}` | `read` | One request |
| `POST /payment-requests/{id}/cancel` | `write` | Sets `cancelled_at`; idempotent; audited. A request with money received (`received > 0`) cannot be cancelled and answers `409`: the books hold that money, and a cancelled label would hide it |

The object: `id`, `customerId`, `destinationId`, `wAddress`, `vaultId`, `assetId`, `expectedAmount`, `reference`, `expiresAt`, `cancelledAt`, `createdAt`, and the derived `status`, `received`, `remaining` (`max(expected - received, 0)`) and `overpaid` (`max(received - expected, 0)`), all amounts as decimal strings like every other amount in the API.

`GET /payments` gains a `destinationId` filter, so a tenant can list the payments of a request. This is a small change of its own; it also needs the index in section 3.6.

### 3.5 Webhook

One new event, `payment_request.updated`, whose data is the request object. It is written to the outbox **in the same transaction** as the payment event that changed the request's state, and only when the derived state changed (before the payment against after it). The tenant already gets `payment.confirmed` for the payment itself; this event says what it did to the request.

Because the type does not start with `payment.`, the outbox rules force `payment_id` to be null, and the dedupe key is free: `payment_request.updated:<request id>:<payment id>`. A replayed page does not write a second event, the same way a replayed payment does not.

**Expiry sends no event in v1.** Nothing happens on the chain when a request expires, so an event would need a timer job. The `status` is always right when read; a tenant that needs the push can poll or wait for a later issue.

The SDK gets a `paymentRequests` resource that mirrors the routes. The dashboard shows requests last.

### 3.6 Cost and what to check when building

- **The aggregate needs an index** on `payments(destination_id)` (partial, `WHERE status = 'confirmed'`), which does not exist today. A list of 100 requests then costs 100 index probes. This is reasoned, not measured: the build must run `EXPLAIN` on the list route and say what it found.
- Doing the sum inside the matcher's transaction (to decide whether to emit `payment_request.updated`) adds one indexed query per payment that lands on a request, and none for the others. The volume harness from QA-07 (`npm run test:volume`, `docs/research/indexer-volume.md`) is the tool to measure it; the claim that the matcher "does not slow down" must not be made before it is run.

## 4. Security and invariants

- **Tenant isolation:** composite foreign keys and RLS like the other tables; the route matrix test (`security/route-matrix.integration.test.ts`) gets every new route in its list and a cross-tenant attack on each.
- **Input:** `expectedAmount` is a decimal string checked against the i128 range; `reference` and every text field refuse NUL characters (a client's bad input is `400`, never `500`); `expiresAt` an ISO date in the future, at most a bound the owners choose.
- **No new way to move money.** A request creates no ledger entry. Posting is still done only by the matcher and by the corrections of P-05 and P-07 (ADR-0015).
- **Replay safety:** the state is a function of `payments`; replaying a ledger range creates no payment (I-05), so it cannot change a request.
- **Audit:** create and cancel are recorded with the actor and the IP, like other mutations (B-11).

## 5. Tests the build must have

1. Each row of the state table, with the boundary on both sides (`received` one unit below, at, one unit above `expected`; `expires_at` one second before and after).
2. A reversed payment moves `paid` back; a late payment that completes an expired request reads `paid`.
3. A payment in another asset, an unattributed one and an assigned one do not count.
4. Create is one transaction: a failure after the destination is written leaves neither; a replay with the same `Idempotency-Key` returns the same request.
5. Duplicate `reference` is `409`; amounts at `0`, `1`, the i128 maximum and one above; NUL in `reference` is `400`.
6. Outbox: one `payment_request.updated` per state change, none when the state did not change, none on a replayed page; the data has the new state.
7. 401, 403 (scope), 404 (another tenant), rate limit, and the route matrix for every new route.
8. A trigger test: the immutable columns cannot be updated, even by the owner's connection.

## 6. Decisions for the owners

These are product choices, not facts, and they are not mine to make:

1. **Build it at all, and when.** My recommendation is after the MVP, since it adds no capability the demo needs.
2. **One destination per request only,** as designed here, or also a request on a customer's permanent address with a payer-supplied reference.
3. **A tolerance** for underpayment (a fixed number of base units or a percentage), or none.
4. **`expired` in the first version,** or only paid, partial and overpaid, which is what FR-18 lists today (the roadmap adds expired).
5. **A push event on expiry,** which needs a scheduled job.
6. **Several assets per request.** This design is one asset per request.

The estimate for the build is about **3 ideal days** (migration and trigger, service and routes, the matcher hook and outbox, the `destinationId` filter and index, SDK, tests, docs). It is a guess from the size of P-05 and P-07, not a measurement; the issue's 1.0 day covers this spec only.

## 7. Out of scope

Refunds and returning an overpayment, partial payments by several senders being told apart (they all add to one request, which is the intent), fiat prices and exchange rates, recurring invoices, a hosted payment page, and assigning an unattributed payment to a request.
