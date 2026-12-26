# System Design

## Core flows

### 1. Create a deposit destination (synchronous, no chain interaction)

```mermaid
sequenceDiagram
  participant T as Tenant server (SDK)
  participant A as API
  participant D as Postgres
  T->>A: POST /v1/destinations {customerId, vaultId} + Idempotency-Key
  A->>D: BEGIN; check customer and vault belong to tenant
  A->>D: UPDATE vault_mux_counters SET next_id = next_id + 1 RETURNING next_id - 1
  A->>A: W = encodeMuxedContractAddress(vault.contractId, id)
  A->>D: INSERT destinations(..., mux_id, w_address); COMMIT
  A-->>T: 201 {id, wAddress, muxId}
```

### 2. Ingest a payment (asynchronous)

```mermaid
sequenceDiagram
  participant I as Indexer
  participant R as Stellar RPC
  participant D as Postgres
  loop poll
    I->>D: lock stream (advisory lock), read cursor
    I->>R: getEvents(filters = registered SAC ids, cursor, limit)
    R-->>I: events, cursor, latestLedger
    I->>D: BEGIN
    I->>D: INSERT raw_events ON CONFLICT DO NOTHING
    I->>I: parse + match (vault, muxId) for NEWLY inserted events
    I->>D: INSERT payments; INSERT journal + postings; INSERT webhook outbox
    I->>D: UPDATE chain_cursors; COMMIT
  end
```

All effects of an event commit together with the cursor advance, or none do.

### 3. Deliver a webhook

Worker claims due deliveries from the outbox, signs the payload, POSTs, records an attempt, and schedules the next attempt on failure (see ADR-0012). BullMQ provides delayed jobs; Postgres remains the source of truth for delivery state.

### 4. Reconcile (P1)

Read the vault's on-chain balance for an asset, read `VAULT_HOLDINGS` from the subledger, report the difference together with the highest indexed ledger so a lagging indexer is not mistaken for a mismatch.

## Consistency model

| Boundary | Guarantee |
|---|---|
| Chain → raw event | Event id is unique; `INSERT ... ON CONFLICT DO NOTHING` |
| raw event → payment → ledger | One DB transaction; unique constraints on event id and `(journal kind, payment id)` |
| DB → webhook outbox | Same transaction as the payment (transactional outbox) |
| Outbox → tenant | **At-least-once.** Tenant must deduplicate by event id |
| API mutation retries | `Idempotency-Key` returns the original response |

We do **not** promise exactly-once delivery. We promise exactly-once *accounting effect*.

## Failure modes

| Failure | Behavior |
|---|---|
| RPC temporarily unavailable | Exponential backoff with jitter; switch to the next configured endpoint after N failures; cursor does not move |
| Indexer crash mid-page | Transaction rolled back; restart re-reads the same page; unique constraints absorb overlap |
| Cursor older than RPC retention | Stream enters `GAP`; alert; indexer stops advancing; operator must backfill (issue I-10) or explicitly accept the gap |
| Postgres down | Indexer and API fail readiness; no data loss, chain remains the source |
| Webhook receiver down | Retries per schedule; delivery marked `failed` after the last attempt; manual redelivery (P2) |
| Duplicate API request | Idempotency key |
| Vault registered by wrong tenant | Unique `(network, contract_id)`; ownership proof is P2 (threat T-09) |

## Scaling notes (not MVP work)

- `getEvents` allows 5 filters × 5 contract ids. More registered assets are split across several calls per poll (see indexer architecture). Event volume per asset was measured in E-05 (VF-31) and what the matcher can take in QA-07 ([indexer-volume](../research/indexer-volume.md)).
- Indexer is single-writer per stream by design. Throughput scaling is by stream (per network), not by replica.
- API and worker scale horizontally; they share only Postgres and Redis.

## What would change the design

- If E-03 shows event ids or ordering are not stable: key raw events on `(ledger, txHash, opIndex, eventIndexInOp)` instead of the RPC id.
- If A-01 (finality) is wrong: add a `pending` status and a confirmation depth.
- If H-05 fails (stack incompatibility): ADR-0003 and ADR-0005 name fallbacks.
