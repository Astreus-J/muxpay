# User Journeys

## J1. Integrate and receive the first payment (Priya, MVP)

| Step | Action | System behavior | Requirement |
|---|---|---|---|
| 1 | Obtains a tenant API key (seed script in MVP) | Key shown once, stored hashed | FR-01 |
| 2 | Deploys her vault contract with her own key (script provided) and registers it: `vaults.register({ contractId })` | MuxPay reads the contract's code hash from the ledger and rejects unknown code | FR-03 |
| 3 | Registers the asset: `assets.register({ sacContractId })` | Validates it is a SAC for a known asset | FR-04 |
| 4 | Creates customer `acme`: `customers.create({ externalId: 'acme' })` | Returns customer id | FR-02 |
| 5 | Creates destination: `destinations.create({ customerId, vaultId })` | Allocates id 1001 (example), derives `W…` | FR-05 |
| 6 | Shows `W…` to the customer | | |
| 7 | Customer (or a script) calls SAC `transfer(from, W…, amount)` | Chain credits the vault, emits event with `to_muxed_id` | CAP-84 |
| 8 | Indexer reads the event | Stores raw event, creates `confirmed` payment, posts ledger entry, enqueues webhook, in one DB transaction | FR-06..10, FR-14 |
| 9 | Her server receives `payment.confirmed` | Signed; she verifies with the SDK helper | FR-13 |
| 10 | Queries `payments.list({ customerId })` | Returns the payment with tx hash and ledger | FR-11, FR-12 |

## J2. Recover after downtime (operations)

1. The indexer is stopped for two hours; payments arrive.
2. It restarts, reads its stored cursor, and re-requests events from the last committed position.
3. Overlapping events are discarded by the unique constraint on the event id; no entry is duplicated.
4. Webhooks for the missed payments are sent. The tenant's receiver deduplicates by `event.id`.
5. If downtime exceeds RPC retention, the indexer marks a **gap**, raises an alert, and refuses to advance silently (see [indexer-architecture](../architecture/indexer-architecture.md)).

## J3. Unattributed deposit (Marcus)

1. Someone transfers directly to the vault's `C…` address with no id, or with an id MuxPay never issued.
2. The indexer records an `unattributed` payment and emits `payment.unattributed`.
3. The tenant reviews it in the dashboard or API. Resolution in the MVP: informational. Manual assignment is `POST /v1/payments/{id}/assignment` (P-07), for administrators.

## J4. Reconcile (Elena, P1)

1. Calls `reconciliation.run({ vaultId, assetId })`.
2. MuxPay reads the vault's on-chain balance and compares it with the attributed total, unattributed total and recorded sweeps.
3. Returns `matched` or the delta with the list of candidate causes (unattributed, not yet indexed ledger range, clawback).

## J5. Rotate an API key

1. Creates a second key; both work during an overlap period.
2. Revokes the first. Audit log records both actions.
