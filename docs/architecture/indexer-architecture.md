# Indexer Architecture

The indexer is the critical component. Its job: turn chain events into exactly-once accounting effects, survive restarts and RPC failures, and never silently skip data.

## Is Stellar RPC alone sufficient?

**For the MVP and live operation: yes.** `getEvents` returns SAC events with topics, value, tx hash and a unique id, supports cursor pagination, and filters by contract id and topic (VF-15, VF-16).

**Not sufficient for**: history older than the retention window (default about 7 days), or recovery after an outage longer than the window. For that, additional infrastructure is required: a self-hosted RPC with a longer window, or a ledger data lake (Galexie, or a provider such as Goldsky Turbo, Mercury, Alchemy). Documented as post-MVP issue I-10. The design makes the limit **detectable** instead of silent (gap detection below).

## Event source

Per network, one **stream**. The stream subscribes to the union of SAC contract ids of enabled `vault_assets`.

```
filters (per request, up to 5 filters × 5 contract ids):
  { type: "contract", contractIds: [sac1..sac5], topics: [["transfer","*","*","**"]] }
  { type: "contract", contractIds: [sac1..sac5], topics: [["mint","*","**"]] }
```

(Topic segments are base64 `ScVal`s; `*` matches one segment, `**` matches zero or more.) The filter cannot enumerate tenants' vaults because of the 5-contract limit; the **match on `to` is done in process** against an in-memory set of registered vault ids refreshed from Postgres. Event volume per asset is unmeasured (H-02).

With more than 25 SACs, the poller issues several requests per cycle. Not an MVP concern (one demo asset).

## Loop

```
loop:
  acquire advisory lock for stream (single writer)
  cursor = read chain_cursors[stream]
  health = getHealth()
  if cursor.ledger < health.oldestLedger -> status = GAP; alert; stop advancing; sleep
  page = getEvents(filters, cursor or startLedger, limit = 1000)
  BEGIN
    inserted = INSERT raw_events ... ON CONFLICT (network, event_id) DO NOTHING RETURNING *
    for e in inserted: parse -> match -> payment + journal + outbox
    UPDATE chain_cursors SET cursor = page.cursor, last_ledger = ..., updated_at = now()
  COMMIT
  if page was empty: advance cursor to health.latestLedger (only inside the same kind of transaction)
  sleep(pollInterval + jitter) unless page was full
```

Poll interval default 2 s (A-02). A full page triggers an immediate next request.

## Idempotency (layers)

| Layer | Mechanism |
|---|---|
| Raw event | PK `(network, event_id)`; `ON CONFLICT DO NOTHING`; only **newly inserted** rows proceed |
| Payment | `UNIQUE (network, event_id)` on `payments` |
| Journal | `UNIQUE (kind, payment_id)` |
| Outbox | `UNIQUE (dedupe_key)` where key = `payment.confirmed:{payment_id}` |
| Cursor | Advances only in the same transaction as effects |
| Concurrency | Advisory lock: second indexer instance waits |

Replaying any ledger range produces zero new rows. This is tested (I-05) with: duplicate page, overlapping pages, crash between insert and cursor update (simulated by aborting the transaction), two concurrent indexers.

## Event parsing

Input: RPC event (`topic[]`, `value`, `id`, `txHash`, `ledger`, `contractId`).

| Topic[0] | Handling |
|---|---|
| `transfer` | `from = topic[1]`, `to = topic[2]` (always non-muxed, VF-05). `value` is either `i128` (plain) or `map{amount: i128, to_muxed_id: u64}` (muxed). |
| `mint` | `to = topic[1]`; same value shapes; `to_muxed_id` kept (VF-06). |
| other (`burn`, `clawback`, `approve`, …) | Stored raw; outflow tracking is P1 (vault movements). |

Output: `NormalizedTransfer { network, eventId, ledger, closedAt, txHash, assetContractId, from, to, amount: bigint, muxedId: bigint | null }`. Amounts parsed as `bigint`, never `number`. IDs parsed as `bigint` (u64 exceeds JS safe integer).

## Matching

1. `to` not in registered vault set → ignore (recorded in raw only).
2. `muxedId == null` → `unattributed` (plain transfer into the vault).
3. `(vault, muxedId)` found in `destinations` → `confirmed`, customer set.
4. `(vault, muxedId)` not found → `unattributed`.

## Recovery and backfill

- **Restart**: resume from the stored cursor; overlap is harmless.
- **First run**: `startLedger` from configuration (`INDEXER_START_LEDGER`), or latest ledger minus a lookback. Registering a vault after funds arrived requires a start ledger earlier than the vault's deployment to catch history; the vault registration records `registered_from_ledger` for this.
- **Gap**: stream status `GAP`. Operator options: backfill from a data source (I-10), or run `indexer accept-gap --to <ledger>` which records the gap in an audit row. The indexer never advances over a gap automatically.

## RPC failures

Timeouts and retries per call; exponential backoff (base 1 s, cap 30 s, full jitter); endpoint list with failover after 3 consecutive failures; circuit state exposed in health. Errors from `getEvents` about out-of-range `startLedger` are mapped to the gap path.

## Finality

Assumed deterministic at ledger close (A-01, to be confirmed by E-03). If it does not hold, add status `pending` and a confirmation depth config.

## Observability

Gauges: `indexer_last_ledger`, `network_latest_ledger`, `indexer_lag_ledgers`, `outbox_pending`. Health: `degraded` if lag > threshold, `down` on `GAP`.

## Out of scope for the MVP

Multiple networks per process, parallel streams, non-SAC tokens, classic memo/`M…` events (H-04), data-lake backfill.
