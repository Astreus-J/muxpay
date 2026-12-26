# Indexer Architecture

The indexer is the critical component. Its job: turn chain events into exactly-once accounting effects, survive restarts and RPC failures, and never silently skip data.

## Is Stellar RPC alone sufficient?

**For the MVP and live operation: yes.** `getEvents` returns SAC events with topics, value, tx hash and a unique id, supports cursor pagination, and filters by contract id and topic (VF-15, VF-16).

**Not sufficient for**: history older than the retention window (default about 7 days), or recovery after an outage longer than the window. For that, additional infrastructure is required: a self-hosted RPC with a longer window, or a ledger data lake (Galexie, or a provider such as Goldsky Turbo, Mercury, Alchemy). Documented as post-MVP issue I-10. The design makes the limit **detectable** instead of silent (gap detection below).

## Event source

Per network, one **stream**. The stream subscribes to the union of SAC contract ids of enabled `vault_assets` of `verified` vaults on that network, read from Postgres on every cycle.

```
filters (per request, up to 5 filters x 5 contract ids = 25 SACs):
  { type: "contract", contractIds: [sac1..sac5], topics: [["transfer","*","*","**"], ["mint","*","**"], ["burn","*","**"], ["clawback","*","**"]] }
  { type: "contract", contractIds: [sac6..sac10], topics: [same four patterns] }
  ...
```

(Topic segments are base64 `ScVal`s; `*` matches one segment, `**` matches zero or more. A filter with several patterns matches an event that fits any of them, measured in VF-49.) The filter cannot enumerate tenants' vaults because of the 5-contract limit; the **match on `to` (and on the sender, for what leaves a vault) is done in process** against an in-memory set of registered vault ids refreshed from Postgres. Event volume per asset is unmeasured (H-02).

More than 25 registered SACs do not fit one request, and one cursor cannot serve several requests with different filters. The indexer therefore **refuses to start with more than 25** (`SacFilterError`, exit code 1) instead of following some and ignoring others. Splitting the registry across streams is post-MVP (one demo asset in the MVP). A SAC registered after the cursor passed its first events is followed only from the cursor on; the vault's `registered_from_ledger` is how a later backfill finds the gap (I-06).

## Loop

```
loop:
  acquire advisory lock for stream (single writer)
  cursor = read chain_cursors[stream]
  health = getHealth()
  every answer carries oldestLedger: if the ledger the stream needs next < oldestLedger -> status = GAP; do not apply the page; stop advancing; sleep   # no extra getHealth call
  if cursor is null: page = getEvents(startLedger = INDEXER_START_LEDGER or health.latestLedger, filters, limit = 1000)
  else:              page = getEvents(pagination.cursor = cursor, filters, limit = 1000)      # never with startLedger/endLedger
  on error -32600 "startLedger must be within the ledger range"  -> GAP if the needed ledger is behind <oldest>; an ordinary failure if it is ahead of <latest> (VF-50); at the edge (VF-51) ask by ledger
  on error -32001 (processing limit)                         -> retry the same cursor with a smaller span (bounded startLedger..endLedger window), keep iterating
  BEGIN
    inserted = INSERT raw_events ... ON CONFLICT (network, event_id) DO NOTHING RETURNING *
    conflicts = existing rows whose tx_hash or value differ from the page -> log CRITICAL, do not overwrite
    for e in inserted: validate (registered contract id, 4 topics, value i128 or map{amount,to_muxed_id: u64}; anything else is stored raw and counted as unrecognized, see VF-47) -> match -> payment + journal + outbox
    UPDATE chain_cursors SET cursor = page.cursor, last_ledger = ledgerOf(page.cursor), updated_at = now()
  COMMIT
  if ledgerOf(page.cursor) < health.latestLedger or page was full: next iteration immediately   # an empty page still advances the cursor, by at most ~10,000 ledgers
  else: sleep(pollInterval + jitter)
```

Measured facts behind this (VF-27 to VF-29): the cursor is the end of the scanned span even for an empty page, one call scans at most about 10,000 ledgers, a cursor cannot be combined with `startLedger`/`endLedger`, and `endLedger` is exclusive. So "advance to `latestLedger`" is not something the indexer does itself: it stores the returned cursor and keeps going until the cursor reaches the tip.

Poll interval default 2 s (A-02), stretched by up to 20% as jitter. A full page, or a short page that stopped before the tip, triggers an immediate next request.

## Idempotency (layers)

| Layer | Mechanism |
|---|---|
| Raw event | PK `(network, event_id)`; `ON CONFLICT DO NOTHING`; only **newly inserted** rows proceed |
| Payment | `UNIQUE (network, event_id)` on `payments` |
| Journal | `UNIQUE (kind, payment_id)` |
| Outbox | `UNIQUE (dedupe_key)` where key = `<type>:{payment_id}`, e.g. `payment.confirmed:{payment_id}` (the table also checks that the key says so) |
| Cursor | Advances only in the same transaction as effects |
| Concurrency | Advisory lock: second indexer instance waits |

Replaying any ledger range produces zero new rows. This is tested (I-05) in `apps/api/src/indexer/replay-and-recovery.integration.test.ts`, against a real Postgres with only the node scripted.

Every scenario ends by comparing a picture of the whole database with the picture a clean run leaves: raw events, payments, vault movements, accounts, journals, postings, webhook events and deliveries, and the cursor. The picture holds no generated id, so an interrupted run can be compared with a clean one.

| Scenario | What it does |
|---|---|
| Page that comes again | Each page delivered a second time right after the first; the whole script again after it finished; the same events cut into pages of 1, 2, 4 and 10 |
| Pages that overlap | Every page repeats the last two events of the one before; a page that starts in the middle of the previous one |
| Crash inside the transaction | A trigger raises while the page writes `raw_events`, `payments`, `accounts`, `journals`, `postings`, `webhook_events`, `webhook_deliveries`, `vault_movements` or the cursor: the picture must equal the one before the attempt (nothing of the page stays), and the page must then apply as if it never failed. Also: a crash on every page in turn, and a backend killed with `pg_terminate_backend` in the middle of the transaction |
| Two indexers at once | The same page sent by two sinks at the same moment (one applies, the one without the stream lock is refused); two streams reading the same events with no lock and no shared cursor (the books are those of one); a second real loop that waits for the first and takes over from its cursor |
| Restart in the middle | A loop stopped after two pages and a new one started from the stored cursor; a node that fails and a matcher that fails along the way |
| Replay of everything | The cursor deleted (the loop reads the whole range again); the cursor moved back to every point of the range in turn |
| Recorded events | The real testnet events of R-01 and E-02 (the payment, ids 0 and 2^64-1, the mint, a transfer to a contract that is not the vault), applied and then applied three more times |

No production code has a hook for the crashes: they are triggers of the test database, which is where a crash is real.

### Mutation check of the constraints

`node scripts/check-idempotency-constraints.mjs` removes, one at a time, each unique constraint that stands between a replay and a duplicate row, runs the whole integration suite on that database and lists the tests that fail. The mutation is applied after the migrations by `MUXPAY_TEST_SCHEMA_MUTATION`, which `test-database.ts` refuses in CI. Result on 2026-12-25 (9 of 9 caught):

| Constraint removed | Failing tests |
|---|---|
| `raw_events (network, event_id)` | 104 (the sink cannot insert at all: `ON CONFLICT` needs it) |
| `payments (network, event_id)` | 2 (matcher: "lets an event become a payment only once", "stops instead of booking over a payment that already exists") |
| `vault_movements (network, event_id)` | 1 |
| `journals (kind, payment_id)` | 3 (including "many callers at once") |
| `journals (kind, movement_id)` | 2 |
| `accounts (type, vault, customer, asset)` | 3 (including "many callers race for the same key") |
| `webhook_events (dedupe_key)` | 7 (outbox replay, mismatch announced once, and others) |
| `webhook_deliveries (event_id, endpoint_id)` | 1 |
| `chain_cursors (stream_key)` | 22 |

The layers are meant to make each other redundant, so the replay suite itself is stopped by the first one (`raw_events`) and does not notice the removal of the deeper ones; those are caught by the tests of the layer that owns them, listed above. The script is the guard: a constraint it reports as `MISSED` is a hole in the suite.

## Event parsing

Input: RPC event (`topic[]`, `value`, `id`, `txHash`, `ledger`, `contractId`).

| Topic[0] | Handling |
|---|---|
| `transfer` | `from = topic[1]`, `to = topic[2]` (always non-muxed, VF-05). `value` is either `i128` (plain) or `map{amount: i128, to_muxed_id: u64}` (muxed). |
| `mint` | `to = topic[1]`; same value shapes; `to_muxed_id` kept (VF-06). |
| `burn` | `from = topic[1]`; `value` is an `i128` only (a burn drops the muxed id, VF-06). Parsed as a `removal` (I-09). |
| `clawback` | `from = topic[1]`; `value` is an `i128`. Parsed as a `removal`, and flagged when it is booked (I-09). |
| other (`approve`, `set_authorized`, …) | Stored raw. |

Output: `NormalizedTransfer { network, eventId, ledger, closedAt, txHash, assetContractId, from, to, amount: bigint, muxedId: bigint | null }`. Amounts parsed as `bigint`, never `number`. IDs parsed as `bigint` (u64 exceeds JS safe integer).

## Matching

1. `to` not in registered vault set → ignore (recorded in raw only).
2. `muxedId == null` → `unattributed` (plain transfer into the vault).
3. `(vault, muxedId)` found in `destinations` → `confirmed`, customer set.
4. `(vault, muxedId)` not found → `unattributed`.

## Recovery and backfill

- **Restart**: resume from the stored cursor; overlap is harmless.
- **First run**: `startLedger` from configuration (`INDEXER_START_LEDGER`), or latest ledger minus a lookback. Registering a vault after funds arrived requires a start ledger earlier than the vault's deployment to catch history; the vault registration records `registered_from_ledger` for this.
- **Gap**: stream status `gap` (`chain_cursors.status`, with `gap_from` and `gap_to`). The indexer never advances over a gap by itself. Operator options: backfill from a data source (I-10), or stop the indexer and run `node dist/cli/accept-gap.js --to <ledger> --operator <name> [--reason <text>]`, which moves the cursor to the end of the ledger before `--to` and writes an append-only row to `gap_acceptances` (who, how many ledgers, the cursors before and after). See *What I-06 implemented* below and the incident runbook.

## RPC failures

Timeouts and retries per call; exponential backoff (base 1 s, cap 30 s, the second half of each step random); endpoint list with failover after 3 consecutive failures; the loop's status carries the endpoints and which are out of rotation, and the health endpoint (I-08) publishes it. A `-32001` is answered by halving the ledger span (below). Errors from `getEvents` about an out-of-range ledger *behind* the node's window are mapped to the gap path; one *ahead of the tip* is an ordinary failure (VF-50).

## Finality

Final at ledger close (A-01 verified, VF-24: closed ledgers are not reorganized, provided the quorums overlap). No `pending` state and no confirmation depth. As a cheap guard against the one residual condition, a replayed event id whose transaction hash or value differs from the stored row is logged as a critical conflict and never overwritten.

## Observability

Gauges: `indexer_last_ledger`, `network_latest_ledger`, `indexer_lag_ledgers`, `outbox_pending`. Health: `degraded` if lag > threshold, `down` on `GAP`. Implemented in I-08: the page transaction stores the node's tip in `chain_cursors.latest_ledger` next to the cursor, and the API reads lag from there (`GET /internal/metrics` on its own listener, the `indexer` object of `/health/ready`, `node dist/cli/status.js`); see `docs/operations/monitoring.md`.

## Out of scope for the MVP

Multiple networks per process, parallel streams, non-SAC tokens, classic memo/`M…` events (H-04), data-lake backfill.

## Implementation status (I-01 to I-03, I-06, I-07)

`apps/api/src/indexer/` holds the loop (`IndexerLoop`), the registry read (`PrismaAssetRegistry`), the Nest wiring (`IndexerService`, started when the application starts and stopped before the database connection closes) and the processing step (`PostgresPageSink`, I-02). The loop talks to three small interfaces (`EventSource`, `AssetRegistry`, `PageSink`), so the node, the registry and the processing step are replaced independently.

- **Processing step** (`PostgresPageSink`): one transaction per page. Inside it, in this order: (1) `INSERT INTO raw_events ... ON CONFLICT (network, event_id) DO NOTHING RETURNING event_id` for the whole page in one statement; (2) a comparison of every event the database already held with what the node sent now, logging `CRITICAL` on a difference and keeping the stored row; (3) the `NewEventsHandler` (the `PaymentMatcher`, I-03), called with **only the events inserted by this page** and with the transaction's client, so what it writes commits with the page; (4) the cursor, last. Any failure rolls back all four and the loop reads the same page again. An empty page moves the cursor and calls nothing.
- **Single writer**: `resumeCursor` takes a Postgres session advisory lock (`pg_try_advisory_lock` on a signed 64-bit hash of `muxpay.indexer:<stream key>`) on a connection of its own and holds it until `close()`. A second instance for the same stream polls for it every 2 s, logs once that it is waiting, reads nothing from the node and writes nothing; stopping it ends the wait. Streams do not block each other. The lock key is derived in the application, not by a Postgres internal function, so it is the same on any server version.
- **A lock lost without notice**: a session lock disappears with its connection, and nothing tells the holder. The connection's `error` and `end` events mark the lock lost, and the next page is refused with `StreamLockLostError`, which ends the loop and the process with exit code 1; the supervisor restarts it and it takes the lock again. As a second line of defence the cursor update is a compare-and-swap (`WHERE cursor = <the cursor this page was read from>`; the first page inserts and fails on an existing row), so a writer whose lock was taken from it cannot move the cursor even before it notices: `CursorConflictError`, also fatal and also rolling the page back.
- **Tables**: `chain_cursors (stream_key PK, network, cursor, last_ledger, updated_at)` and `raw_events (network, event_id PK, ledger, closed_at, tx_hash, contract_id, topics jsonb, value, ingested_at)`, with CHECKs on the shapes the node guarantees and triggers that reject `UPDATE`, `DELETE` and `TRUNCATE` on `raw_events` (provenance). The stream key is `stellar:<network>:sac-events`. Differences from the design tables are in [database design](database-design.md#what-i-02-implemented-and-where-it-differs-from-the-tables-above).
- **Not in I-02**: the `chain_cursors.status` and gap columns (added by I-06, below), a `waiting for lock` state in `status()` (the loop reports `starting` meanwhile; I-08 may add it), the replay command.
- **The cursor moves only after the processing step accepted the page.** A failure in the node call, the registry read or the processing step leaves it where it was and the same page is read again.
- **Waits**: poll interval with up to 20% jitter when caught up; after a failure, 1 s doubling to 30 s with the second half random, reset by the first success.
- **Errors**: every error is retried except two kinds that end the loop and the process with exit code 1: a registry that does not fit one request (`SacFilterError`) and an `IndexerFatalError` (lost stream lock, moved cursor). A cursor that comes back behind the one sent is refused (`CursorRegressionError`). A `-32600` for a ledger behind the node's window is a gap (state `gap`, below); a `-32001` is answered with a smaller span (I-07, below).
- **Shutdown**: `stop()` aborts a request that is still on its way (nothing was applied, so nothing is lost) and waits for a page the processing step already holds, including its cursor. `IndexerService.onModuleDestroy` calls it, and Nest runs that hook before `PrismaService` disconnects (tested).
- **State** (`IndexerLoop.status()`): `starting`, `catching_up`, `caught_up`, `no_assets`, `backing_off`, `gap`, `stopped`, `failed`, plus the cursor, the node's tip, the count of consecutive failures, the ledger span while the node refuses heavier scans (`scanWindow`) and the RPC endpoints with their failover state (`endpoints`). I-08 exposes it.

- **A node that refuses a heavy scan** (I-07, `-32001`, VF-29): not a failure yet. In the same cycle the loop asks again for a bounded range `[startLedger, startLedger + span)`, starting with 5,000 ledgers and halving (2,500, 1,250 ... 1) until the node answers; only a refusal at one ledger is a failure, with the usual backoff. A cursor cannot be combined with a ledger range (VF-28), so the bounded request starts at the ledger the cursor leads to: the next one after the end of a ledger, the same one after an event id. The node then sends that ledger's earlier events again; the loop drops every event at or before the cursor, so the page carries only new events. The span that worked is kept for the following pages and doubled after three successes, up to the point where plain cursor requests (about 10,000 ledgers) are used again. `endLedger` is exclusive and may exceed the tip; a start ahead of the tip is an error that looks like a gap (VF-50), so the loop reads the tip first and waits instead of asking.
- **Fault injection** (I-07): the loop test replays 25 seeded schedules of node errors (unavailable, refused span, rejected request) and processing-step failures over a 120-event stream and checks that every event arrives once, in order, with the cursor only moving forward and no wait above 30 s; an integration test does the same with the real sink and Postgres and checks `raw_events` holds the complete set once.

- **Retention gap** (I-06, T-03): the stream stops, says so, and skips nothing. It is found two ways, both without an extra call: the node answers `-32600` for a ledger behind its window, or it answers a page whose `oldestLedger` is after the ledger the stream needs next (a node that serves silently from its oldest ledger would otherwise skip what lies in between, so such a page is **not applied**). The ledger the stream needs is the one after the cursor's ledger when the cursor ends it, or the cursor's own ledger when it is an event id; with no cursor yet it is `INDEXER_START_LEDGER`. The same `-32600` also answers a ledger *ahead of the tip* (VF-50), which is a lagging node and an ordinary failure with backoff, not a gap. At the one-ledger edge, where the node refuses a cursor but still serves the ledger it leads to (VF-51), the loop asks by ledger and goes on.
- **While in a gap** the loop's state is `gap` and `status().gap` has the first ledger not read and the node's oldest. It keeps asking at the poll pace (not the failure backoff, and it does not count as a failure), so a node that serves the cursor again, a failover to a longer window for example, lets the stream go on from the same cursor with nothing lost; the first page that applies clears the gap. The sink writes `chain_cursors.status = 'gap'`, `gap_from`, `gap_to` (the node's oldest ledger, null when its message did not say) and `gap_detected_at` once per gap, only for the row whose cursor is the one the gap was found at; a CHECK keeps a running stream free of gap columns and a gap stream described. A new stream whose `INDEXER_START_LEDGER` is older than the node's window has no row to mark: the loop is in state `gap` and logs which setting to change.
- **`accept-gap`** (`node dist/cli/accept-gap.js --to <ledger> --operator <name> [--reason <text>]`; inside compose: `docker compose --profile app run --rm --no-deps indexer node dist/cli/accept-gap.js ...` after `docker compose stop indexer`). `--to` is the first ledger to read from now on and is required, as is `--operator`. It takes the stream's advisory lock, so it **refuses while an indexer runs**, and it refuses a stream that is not in a gap, a `--to` that is not after the first ledger not read (nothing would be skipped) and one older than the node's oldest ledger when the gap was found (it would be refused again). In one transaction it moves the cursor to the end of ledger `--to - 1`, clears the gap and inserts the `gap_acceptances` row: operator, operating-system user, optional reason, the ledgers given up (`from` to `to - 1`), the cursors before and after. The row cannot be updated, deleted or truncated (trigger) and has no foreign key, so it outlives the stream's row. Choose a `--to` well inside the node's window: the window keeps moving, and one at its very edge is gone by the time the indexer starts. The payments in the skipped ledgers are not seen; reconciliation (P-04) finds them.

- **Matcher** (`PaymentMatcher`, I-03), inside the page transaction. For the events the page stored for the first time it parses each one with the SAC parser against the registry the request was built from, then reads in this transaction (a) the verified vaults on this network whose contract id is the destination of a transfer of the page, with the assets they hold enabled, and (b) the destinations named by the page's muxed transfers, in one query that compares `(vault_id, mux_id)` as NUMERIC. The decision is a pure function (`decideMatch`, table-tested): `to` not a followed vault, or the vault does not hold the asset enabled, or a zero amount, is ignored; no mux id, or an unknown one, is `unattributed`; a known `(vault, mux id)` is `confirmed` with the destination's customer. The tenant always comes from the vault. Payments are inserted in the node's order, then each is booked with `postPayment` (P-02): a confirmed payment credits its customer, an unattributed one credits the vault's unattributed account.
- **Decisions the rules above leave open**: only a **verified** vault is followed, so a transfer into a pending or disabled vault stays in `raw_events` and creates no payment (the registry read makes the same choice for assets). An asset the vault does not hold, or holds disabled, is ignored: otherwise anyone could put tokens of their choosing on a tenant's books by sending them to its vault. Both show in the log counts of the page. An ignored transfer is **not matched again later**: if the vault is verified afterwards, the earlier transfer stays in `raw_events` without a payment until a replay from raw events exists (not built; see the backfill note under Recovery). An event of a registered SAC that the parser cannot read is stored raw, creates no payment and is logged at `warn` with its reason and event ids (VF-47).
- **Not in I-03**: the status transitions (P-03, since done), vault outflows (I-09, below). The outbox and the `payment.unattributed` event arrived with W-03, below. Metrics for matched, ignored and unrecognized events arrive with I-08; until then the page summary is a log line.

- **Vault movements** (I-09, `PaymentMatcher`, `vault-movement-writer.ts`): what leaves a vault is booked in the same page transaction as what arrives. Three events count: a `transfer` whose **sender** is a followed vault (a `withdraw` or a `sweep`: the vault contract calls the SAC, which emits the plain transfer, VF-27), a `burn` of the vault's balance and a `clawback` of it. The page's vault lookup now covers the senders and the burned-from addresses as well as the destinations. `decideMovement` (no I/O, a table of cases) applies the rules of the payments: the vault must be verified and hold the asset enabled, and a zero amount is ignored. A movement is one `vault_movements` row, unique per raw event (`outflow`, `burn` or `clawback`, with the destination of an outflow), and one `movement` journal: `-X` on `VAULT_HOLDINGS` and `+X` on a new `VAULT_OUTFLOWS` account of the vault and asset. The other side is an account of its own because no customer is behind the money: what customers were credited does not change, the vault holds less, and reconciliation (P-04) compares the holdings with the chain. A clawback is also logged at `warn` (vault, asset, amount, event): it is the issuer acting on a balance, and the filters now ask the node for `burn` and `clawback` too. A transfer into one vault from another followed vault is a payment of the receiver **and** an outflow of the sender; a vault that sends to itself is ignored, as a payment and as an outflow (`self_transfer`): nothing came in and nothing left, and booked as a deposit it would credit a customer when the event carries a mux id. An outflow of funds the subledger never saw arrive (they were there before registration) makes the holdings negative, which the balances endpoint shows as is. The page log line gains `movements`.
- **Outbox** (W-03, `webhooks/outbox.ts`): the matcher announces every payment it books, in the same transaction, after the payment and its journal. For each payment it writes one `webhook_events` row, `payment.confirmed` or `payment.unattributed` by status, holding the complete envelope (checked against the published schema first: a payment whose envelope does not parse is a bug on our side, and it rolls the page back instead of queueing what no consumer could read), under the dedupe key `<type>:<payment id>`; then, **for the events that call created**, one `webhook_deliveries` row per endpoint of the payment's tenant that is `active` and lists the type in `events`, `pending` and due at once. Consequences, each with a test: a replay (the same page again, an overlapping page, a retry after a crash) writes no event and no delivery, because a payment exists once per chain event and an event once per payment; a page that fails after the outbox wrote leaves nothing, with the payment; an endpoint created after the event never receives it, and one disabled afterwards keeps the rows it has (the delivery worker, W-05, must read the endpoint's status when it sends); a tenant with no subscribed endpoint still gets the event row, as the record. The fan-out is one read of the active endpoints of the page's tenants and bulk inserts of at most 1000 rows. The page log line gains `webhookEvents` and `webhookDeliveries`. A mint (no sender) is announced with `from: null`, as the payments API already shows it; the published schema was loosened for that, see ADR-0012. Not here: sending (W-05), the delivery log (`webhook_attempts`), `reconciliation.mismatch` events (P-04).
