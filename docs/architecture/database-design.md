# Database Design

PostgreSQL. Prisma for schema, migrations and queries; **raw SQL migrations** for what Prisma cannot express (partial unique indexes, immutability triggers, deferred balance constraint, RLS). See ADR-0003.

## Conventions

- Primary keys: UUIDv7 (`uuid`) for MuxPay entities; natural composite keys for chain data.
- Money: `NUMERIC(39,0)` base units (an `i128` has up to 39 digits). TypeScript side: `bigint`. API side: decimal string.
- Stellar `u64` ids: `NUMERIC(20,0)`.
- Every tenant-owned table has `tenant_id uuid NOT NULL` and an index starting with it.
- Timestamps `timestamptz`, UTC.
- No hard deletes of financial rows. Soft state via `status`.

## Entity overview

```mermaid
erDiagram
  tenants ||--o{ api_keys : has
  tenants ||--o{ customers : has
  tenants ||--o{ vaults : owns
  tenants ||--o{ webhook_endpoints : has
  vaults ||--o{ destinations : issues
  customers ||--o{ destinations : receives
  vaults }o--o{ assets : "vault_assets"
  raw_events ||--o| payments : produces
  destinations ||--o{ payments : attributed
  payments ||--|| journals : posts
  journals ||--|{ postings : has
  accounts ||--o{ postings : receives
  payments ||--o{ webhook_events : triggers
  webhook_events ||--o{ webhook_deliveries : fans_out
  webhook_deliveries ||--o{ webhook_attempts : logs
```

## Tables

### Tenancy

| Table | Key columns | Constraints |
|---|---|---|
| `tenants` | `id`, `name`, `status`, `created_at` | |
| `api_keys` | `id`, `tenant_id`, `prefix`, `key_hash`, `scopes text[]`, `last_used_at`, `expires_at`, `revoked_at`, `created_at` | `UNIQUE(prefix)`; `key_hash` is HMAC-SHA256 of the key with a server pepper (keys are 256-bit random, so a fast keyed hash is appropriate) |
| `customers` | `id`, `tenant_id`, `external_id`, `name`, `metadata jsonb`, `created_at` | `UNIQUE(tenant_id, external_id)` where `external_id IS NOT NULL` |

### Chain registry

| Table | Key columns | Constraints |
|---|---|---|
| `assets` | `id`, `network`, `sac_contract_id`, `code`, `issuer`, `decimals` | `UNIQUE(network, sac_contract_id)` |
| `vaults` | `id`, `tenant_id`, `network`, `contract_id`, `wasm_hash`, `status`, `registered_from_ledger`, `created_at` | `UNIQUE(network, contract_id)`: one vault belongs to one tenant |
| `vault_assets` | `vault_id`, `asset_id`, `enabled` | PK `(vault_id, asset_id)` |
| `vault_mux_counters` | `vault_id`, `next_id numeric(20,0)` | PK `vault_id`; allocation `UPDATE ... RETURNING` is atomic |
| `destinations` | `id`, `tenant_id`, `customer_id`, `vault_id`, `mux_id numeric(20,0)`, `w_address`, `label`, `created_at` | `UNIQUE(vault_id, mux_id)`; `UNIQUE(w_address)`; composite FK so customer and vault belong to the same tenant |

### Indexing

| Table | Key columns | Constraints |
|---|---|---|
| `chain_cursors` | `stream_key` PK, `network`, `cursor`, `last_ledger`, `status` (`running`/`gap`), `gap_from`, `gap_to`, `gap_detected_at`, `updated_at` | |
| `gap_acceptances` | `id`, `stream_key` (a name, no foreign key), `network`, `from_ledger`, `to_ledger`, `ledgers_skipped`, `cursor_before`, `cursor_after`, `operator`, `os_user`, `reason`, `accepted_at` | Append-only (trigger). One row per `accept-gap` |
| `raw_events` | `network`, `event_id`, `ledger`, `closed_at`, `tx_hash`, `tx_index`, `op_index`, `contract_id`, `topics jsonb`, `value text`, `ingested_at` | PK `(network, event_id)` |

### Payments

| Table | Key columns | Constraints |
|---|---|---|
| `payments` | `id`, `tenant_id`, `network`, `event_id`, `vault_id`, `destination_id` null, `customer_id` null, `asset_id`, `amount numeric(39,0)`, `from_address`, `tx_hash`, `ledger`, `occurred_at`, `status`, `created_at` | `UNIQUE(network, event_id)`; `CHECK(amount > 0)`; `CHECK(status='confirmed' → customer_id NOT NULL)`; `CHECK(status='unattributed' → customer_id IS NULL)` |

`status` ∈ `confirmed`, `unattributed`, `reversed` (ADR-0015). Status changes are limited to `unattributed → confirmed` (manual assignment, P2) and `→ reversed` (P2), each with a journal entry.

### Subledger (ADR-0015)

| Table | Key columns | Constraints |
|---|---|---|
| `accounts` | `id`, `tenant_id`, `type` (`VAULT_HOLDINGS`, `CUSTOMER`, `UNATTRIBUTED`, `VAULT_OUTFLOWS`), `vault_id`, `customer_id`, `asset_id` | `UNIQUE(type, vault_id, customer_id, asset_id)` with `NULLS NOT DISTINCT` |
| `journals` | `id`, `tenant_id`, `kind` (`payment`, `reversal`, `adjustment`, `movement`), `payment_id`, `movement_id`, `created_at` | `UNIQUE(kind, payment_id)`, `UNIQUE(kind, movement_id)` |
| `vault_movements` (I-09) | `id`, `tenant_id`, `network`, `event_id`, `vault_id`, `asset_id`, `kind` (`outflow`, `burn`, `clawback`), `amount numeric(39,0)`, `counterparty`, `tx_hash`, `ledger`, `occurred_at`, `created_at` | `UNIQUE(network, event_id)`; `CHECK(amount > 0)`; append-only (trigger) |
| `postings` | `id bigserial`, `journal_id`, `account_id`, `asset_id`, `amount numeric(39,0)` signed (debit +, credit −) | Deferred constraint trigger: `SUM(amount) = 0` per journal. `BEFORE UPDATE OR DELETE` trigger raises: **append-only** |

A confirmed payment of `X` posts `+X` to `VAULT_HOLDINGS(vault, asset)` and `−X` to `CUSTOMER(customer, asset)`. An unattributed one credits `UNATTRIBUTED(vault, asset)` instead. Customer balance = `−SUM(postings)` on the customer account. Corrections are new journals, never edits.

### Webhooks

| Table | Key columns | Constraints |
|---|---|---|
| `webhook_endpoints` | `id`, `tenant_id`, `url`, `events text[]`, `status`, `secret_ciphertext`, `secret_key_id`, `previous_secret_ciphertext`, `previous_secret_key_id`, `previous_secret_expires_at`, `created_at`, `disabled_at` | URL validated (https; no private IP ranges in production). Secret encrypted with an app key (AES-256-GCM, nonce ‖ ciphertext ‖ tag, tenant id as associated data) because it must be recoverable to sign; `secret_key_id` names the key for rotation. W-08 adds the previous secret (same encryption) with an expiry after `created_at`; the three previous-secret columns are set together or all `NULL`, so deliveries dual-sign during the overlap. Disabling keeps the row |
| `webhook_events` (outbox) | `id` (event id `evt_` + 32 hex), `tenant_id`, `type`, `payment_id` (null for a kind that has no payment), `payload jsonb`, `dedupe_key`, `created_at` | `UNIQUE(dedupe_key)`; `UNIQUE(tenant_id, id)`; composite FK `(tenant_id, payment_id)` to `payments`. The `payload` is the **whole envelope**, so every retry sends the same body under the same id. CHECKs: the id and type formats, `payload.id` and `payload.type` equal the row's, a `payment.*` event names its payment and nothing else does, the key of a payment event is `<type>:<payment id>` and the payload announces that payment. Never updated (trigger); deleting stays possible for a retention job, but not while a delivery refers to the event |
| `webhook_deliveries` | `id`, `tenant_id`, `event_id`, `endpoint_id`, `status` (`pending`/`delivered`/`failed`), `attempt_count`, `next_attempt_at`, `last_status_code`, `last_error`, `delivered_at`, `created_at` | `UNIQUE(event_id, endpoint_id)`; index on `(status, next_attempt_at)`; composite FKs `(tenant_id, event_id)` and `(tenant_id, endpoint_id)`, so an event is delivered only to endpoints of its own tenant. CHECKs: `next_attempt_at` is set exactly while `pending`, `delivered_at` exactly when `delivered`, a delivered one has at least one attempt, status code 100 to 599, error text up to 2000 characters. W-03 writes the row as `pending` and due at once; W-05 moves it |
| `webhook_attempts` (W-05) | `id`, `tenant_id`, `delivery_id`, `attempt_number`, `attempted_at`, `status_code` (null when nothing answered), `duration_ms`, `error` (null on a 2xx; a short sentence, never the response body) | append-only: a trigger refuses `UPDATE`. `UNIQUE(delivery_id, attempt_number)`; composite FK `(tenant_id, delivery_id)` with `RESTRICT`, so a delivery with a log cannot be deleted. CHECKs: `attempt_number >= 1`, status 100 to 599, `duration_ms >= 0`, `error` at most 2000 characters, and every row says either what answered or what went wrong |

### Operations

| Table | Key columns |
|---|---|
| `idempotency_keys` | `tenant_id`, `key`, `request_hash`, `response_status`, `response_body`, `created_at`; PK `(tenant_id, key)`; TTL 24 h |
| `audit_log` (P1) | `id`, `tenant_id`, `actor_key_id`, `action`, `resource_type`, `resource_id`, `ip`, `details jsonb`, `created_at`; append-only |

## Tenant isolation

Layer 1 (P0): `TenantContext` required by every service method; every query filters on `tenant_id`; integration test asserts a second tenant gets 404 for the first tenant's ids.
Layer 2 (B-12, ADR-0016): Postgres row-level security. Tenant-facing queries run as the `muxpay_tenant` role with `app.tenant_id` set for the transaction (`SET LOCAL ROLE`, `set_config(..., true)`); every table with a `tenant_id` has a `tenant_isolation` policy (`USING` and `WITH CHECK` on `app_tenant_id()`), so a query that forgot the tenant sees nothing of other tenants.
The indexer, the worker, authentication and the command line tools operate under the connection's own system role (the table owner, not forced through the policies); the indexer derives `tenant_id` from the matched vault.

## What B-02 implemented, and where it differs from the tables above

- `customers`: plain `UNIQUE(tenant_id, external_id)`. Postgres treats NULLs as distinct, so this is exactly "unique where `external_id IS NOT NULL`" without a partial index.
- Enums `network` (`testnet`, `mainnet`), `tenant_status` (`active`, `suspended`) and `vault_status` (`pending`, `verified`, `disabled`). The status values are a B-02 decision, not a documented one; change them in a new migration if the verification flow (S-02) needs others.
- Composite foreign keys are in `schema.prisma`: `destinations (tenant_id, customer_id)` and `(tenant_id, vault_id)`, backed by `UNIQUE(tenant_id, id)` on `customers` and `vaults`. Every relation is `ON DELETE RESTRICT ON UPDATE RESTRICT`, so a customer or vault cannot be moved to another tenant after destinations exist.
- `api_keys.key_hash` is `bytea` (32 bytes, checked), not text.
- Hand-written SQL in the same migration: format CHECKs (contract id `C` + 55, W address `W` + 68, wasm hash 64 lowercase hex, u64 ranges), the trigger that creates a vault's counter row, `allocate_mux_id(vault_id)`, a trigger that stops a counter from decreasing, and a trigger that makes `destinations` identity columns immutable (only `label` can change).
- Ids are UUIDv7 generated by Prisma (`@default(uuid(7))`); Postgres 17 has no `uuidv7()`, so inserts that bypass Prisma must supply the id.
- `allocate_mux_id` serializes callers per vault on the counter row. Call it in the transaction that inserts the destination (`allocateMuxId(tx, vaultId)`). A rolled-back transaction gives the id back, which is safe because ids become visible only on commit.

## What P-01 implemented, and where it differs from the subledger tables above

- Enums `account_type` (`vault_holdings`, `customer`, `unattributed`, `vault_outflows`, `reversal_payable`) and `journal_kind` (`payment`, `reversal`, `adjustment`).
- `accounts`: `vault_holdings` and `unattributed` accounts set `vault_id` and leave `customer_id` NULL; `customer` accounts set `customer_id` and leave `vault_id` NULL, so a customer has one account per asset across vaults. A CHECK enforces this. The unique index is `NULLS NOT DISTINCT`, written by hand in the migration because Prisma cannot express it. `ensureAccount` (`src/ledger/ledger-account.ts`) creates an account on first use, safely under concurrency.
- `journals.payment_id` has no foreign key yet: the `payments` table arrives with I-03, which adds it (done, see "What I-03 implemented"). `UNIQUE(kind, payment_id)` already makes a payment bookable once per kind.
- `postings` carry `tenant_id` and `asset_id`. Two composite foreign keys keep a posting inside one tenant: `(tenant_id, journal_id)` and `(tenant_id, account_id, asset_id)`, the second also forcing the posting's asset to equal the account's asset. Amounts are non-zero.
- The balance rule is per journal **and per asset**, so `+X` of one asset cannot offset `-X` of another. A deferred constraint trigger runs at COMMIT on every posting and every journal insert; a journal without postings is rejected too.
- `accounts`, `journals` and `postings` reject `UPDATE`, `DELETE` and `TRUNCATE` by trigger. Corrections are new journals.

## What P-02 implemented

`postPayment` (`src/ledger/payment-posting.ts`) books one payment inside the caller's transaction: it gets or creates the vault holdings account and the customer (or unattributed) account, inserts the `payment` journal and posts `+X` to the vault and `-X` to the credit account. Idempotency comes from `UNIQUE(kind, payment_id)`: the journal insert is `ON CONFLICT DO NOTHING`, so a replay, even a concurrent one, finds the existing journal and writes nothing (`created: false`). Amounts must be between 1 and `i128::MAX` and are handled as `bigint`. `vaultHoldings`, `customerBalance` and `unattributedBalance` (`src/ledger/balances.ts`) read balances back; a credit account is stored negative, so its balance is the negated sum, and each helper filters by tenant (where it has one) and by asset.

Two caller obligations: a replay is recognised by `paymentId` alone and nothing else is compared, so the caller passes the same data every time (the foreign key to `payments` that I-03 added keeps the tenant right, nothing else); and the transaction must run at `READ COMMITTED`, the default, because under `REPEATABLE READ` or `SERIALIZABLE` concurrent replays fail with a write conflict and must be retried (the result is still one journal).

## What I-02 implemented, and where it differs from the tables above

- `chain_cursors` has `status` (`running` or `gap`: there is no `stopped`, a stopped process leaves the row as it was), `gap_from` (the first ledger not read), `gap_to` (the oldest ledger the node served when the gap was found, null if unknown) and `gap_detected_at` since I-06. A CHECK ties them: a stream in a gap has `gap_from` and `gap_detected_at`, a running one has none of the three. `gap_acceptances` is new in I-06 and has no foreign key to `chain_cursors`, so the record of who accepted a loss survives anything done to the stream's row.
- `raw_events` has no `tx_index` or `op_index`: the `getEvents` response has no such fields (VF-27); the position is in `event_id`. It has `(network, ledger)` as an index, for the backfill that I-06 will need.
- CHECKs: `event_id` and `cursor` are `<19 digits>-<10 digits>`, `contract_id` is `C` + 55 base32 characters, `tx_hash` is 64 lowercase hex, `ledger` is positive, `topics` is a JSON array. The database refuses a row the node could not have sent, which makes the page fail instead of storing it.
- `raw_events` rejects `UPDATE`, `DELETE` and `TRUNCATE` by trigger (error `23000`), like the ledger tables. A stored event is what the node said; a correction is a new fact elsewhere, never an edit.
- The advisory lock is not a table: see the [indexer architecture](indexer-architecture.md#implementation-status-i-01-to-i-03-i-06-i-07).

## What I-03 implemented, and where it differs from the `payments` row above

- `payments` has the columns listed, with `from_address` nullable (a `mint` has no sender) and the enum `payment_status` (`confirmed`, `unattributed`, `reversed`).
- **Tenant isolation is in the foreign keys**, not only in the matcher. A payment names its vault with `(tenant_id, vault_id)`, its customer with `(tenant_id, customer_id)` and its destination with `(destination_id, tenant_id, vault_id, customer_id)`, so a payment cannot point at another tenant's customer, at a destination of another vault, or at a destination whose customer is not the payment's. A composite key with a NULL column is not checked, so `destination_id` set implies `customer_id` set by a CHECK; without it a payment could name a destination and skip the check.
- `(vault_id, asset_id)` references `vault_assets`: a payment can only be of an asset its vault holds. `(vault_id, network)` references `vaults(id, network)`: a payment is on its vault's network. `(network, event_id)` references `raw_events`: every payment has the event it came from.
- `journals (tenant_id, payment_id)` now references `payments (tenant_id, id)`, so a journal and its payment are of one tenant. It does not apply while `payment_id` is NULL.
- CHECKs: `amount` from 1 to i128::MAX, `tx_hash` 64 lower-case hex, `ledger` positive, `from_address` a `G...` or `C...` address when present, `confirmed` implies a customer, `unattributed` implies none. A `reversed` payment keeps what it had.
- Triggers: a payment cannot be deleted (TRUNCATE is refused because the append-only journals reference payments), and what the chain reported (id, tenant, network, event, vault, asset, amount, sender, hash, ledger, time, creation time) cannot change. `status`, `destination_id` and `customer_id` stay editable: the transitions and their guard are P-03.
- Mux id 0 never matches: `destinations.mux_id` starts at 1 (B-02), so a transfer to mux id 0 is unattributed.

## What B-08 implemented

`idempotency_keys` (migration `20261219140000_idempotency_keys`) follows the table above, plus `locked_at` (when the current attempt took the key) and two constraints: the key is 1 to 255 characters, and a row either has no response yet (`response_status` and `response_body` both NULL) or a 2xx/3xx status, so an error is never stored.

The interceptor (`src/idempotency/`) is insert-first: `createMany(skipDuplicates)` is an `INSERT ... ON CONFLICT DO NOTHING` on the primary key, so of any number of concurrent requests exactly one gets `count = 1` and runs. The others read the row: another `request_hash` is a 422, a stored response is replayed, and a row still running is a 409. `request_hash` is SHA-256 of the method, the target with its query and the key-sorted body. A row still running after 60 s is taken over by whoever moves `locked_at` first (a conditional update); a row older than 24 h is deleted when its key is met again, and `IdempotencyService.purgeExpired()` deletes them in bulk for a periodic job.

Limits to know: the handler's own writes and the stored response are not one transaction, so a crash between the two re-runs the handler after the 60 s (handlers that write money must also be idempotent by their own keys, as P-02 is). A takeover can run a handler twice if the first attempt was merely slower than 60 s. A handler that answers `null` replays as an empty body. The replayed status is the one the route declares, which is what the first answer used.

## What B-11 implemented

`audit_log` (migration `20261219160000_audit_log`) follows the row above, with `resource_id` as text (an id of any table) and three constraints: `action` is `<resource>.<verb>` in lower case, the two resource columns are not empty, and `details` is a JSON object. `actor_key_id` is nullable (an operator at the command line) and is a composite foreign key `(tenant_id, actor_key_id)` to `api_keys`, which gets a `UNIQUE (tenant_id, id)` for it, so an entry cannot name a key of another tenant. Both foreign keys are `RESTRICT`.

Append-only is a `BEFORE UPDATE OR DELETE` row trigger plus a `BEFORE TRUNCATE` statement trigger that raise `integrity_constraint_violation`. `resource_id` has no foreign key on purpose: the entry has to outlive what it describes. The indexes are `(tenant_id, created_at DESC)` for the trail of a tenant and `(tenant_id, resource_type, resource_id)` for the history of one thing. There is no read route yet.

## What B-05 implemented

No new table: B-05 writes `assets`, `vaults` and `vault_assets` as B-02 defined them.

- `assets` has no tenant. A row is a fact of the chain (a SAC, the asset it wraps, its decimals), read from the contract instance at registration, so a second tenant registering the same SAC gets the same row and nothing is written. A native asset is stored with code `XLM` and a null issuer.
- A vault is `verified` as soon as it is registered, because registration is the verification (Wasm hash on the allow-list); `pending` is not used yet and exists for a verification that takes time. `registered_from_ledger` is the ledger the node answered at, so a transfer before it is known not to belong to the registration.
- `UNIQUE (network, contract_id)` decides who owns a vault when two tenants register it at once: one insert wins, the other is a `409`. Registering a vault you already hold, and enabling an asset already enabled, are not errors: both are one `INSERT ... ON CONFLICT`, or a read, so concurrent retries cannot fail on the key.
- `vault_assets` has no tenant column. Writing to it goes through a vault that was just read with the tenant's own client; the tenant of a vault cannot change (trigger), so the check does not go stale.

## What P-03 implemented

No new column: P-03 adds the rule for how `payments.status` moves (migration `20261219170000_payment_status_transitions`).

- The edges are `unattributed → confirmed` (manual assignment, P-07), `unattributed → reversed` and `confirmed → reversed` (corrections, P-05). `reversed` is final and a confirmed payment never becomes unattributed again.
- A trigger (`payments_status_transitions`, `BEFORE UPDATE`) enforces them whatever writes to the table, and also keeps the customer and the destination fixed: they change only in the move `unattributed → confirmed`. Together with the CHECKs of the payments migration (a confirmed payment has a customer, an unattributed one has none) a payment cannot be in a state the model does not describe. Every refusal is `integrity_constraint_violation` (`23000`).
- `src/payments/payment-status.ts` holds the same table for the code that will move payments (`canTransition`, `assertTransition`), so it can fail with a clear error before the database does. A test runs every pair of statuses through both and requires them to agree.
- The trigger is not the whole of P-05 or P-07: moving a payment also needs its journal (a reversal or an assignment), which those issues add.

## What I-09 implemented

Two migrations: `20261219180000_vault_movement_enums` adds the enum values `account_type.vault_outflows` and `journal_kind.movement` and nothing else (Postgres does not let a value be used in the transaction that adds it), and `20261219180100_vault_movements` uses them.

- `vault_movements` follows `payments`: one row per raw event (`UNIQUE(network, event_id)`, foreign key to `raw_events`), composite foreign keys that keep it on its vault's tenant and network and on an asset the vault holds, `amount` from 1 to i128::MAX, `tx_hash` and `ledger` shaped like a payment's. `counterparty` is the `G...` or `C...` an `outflow` went to and is NULL for a `burn` and a `clawback` (CHECK, written so that a NULL outflow address is refused). Append-only: a trigger refuses `UPDATE` and `DELETE`, and one refuses `TRUNCATE ... CASCADE` (a plain `TRUNCATE` is already refused, the journals refer to the table).
- A movement's journal is `kind = 'movement'` with `movement_id` set and `payment_id` NULL; any other kind has no `movement_id` (CHECK `journals_movement_link`). A composite foreign key `(tenant_id, movement_id)` keeps it on the movement's tenant.
- `VAULT_OUTFLOWS` is the other side of a movement: `-X` on `VAULT_HOLDINGS`, `+X` on `VAULT_OUTFLOWS(vault, asset)`. It is an account of a vault like the holdings one (the CHECK `accounts_type_columns` lists it with them), never negative, and it keeps customers' balances from changing when money leaves. ADR-0015 lists three account types; this adds a fourth for the reason above.
- `GET /v1/vaults/{id}/balances` gains `outflows`. `total` is what the subledger says the vault holds, so it falls by what left; `attributed` (what customers were credited) does not. `total` can be below zero when more left than the subledger saw arrive, so its pattern allows a sign.

## Migration policy

Forward-only. Destructive changes need an ADR note. Constraints and triggers live in hand-written SQL appended to the generated migration under `apps/api/prisma/migrations`. CI applies the migrations to a clean database (`prisma migrate deploy`) and fails if `prisma migrate diff --from-config-datasource --to-schema prisma/schema.prisma` finds differences, so a hand-written object that Prisma would try to undo is caught.

Workflow: edit `schema.prisma`, run `npm run db:migrate:dev -w @muxpay/api -- --create-only --name <name>`, append the hand-written SQL, then apply. Commit the migration folder.

## Retention

`raw_events`: keep (cheap, provenance). `webhook_attempts`: 90 days (configurable). Financial tables: never deleted.
