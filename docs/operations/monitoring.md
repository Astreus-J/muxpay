# Monitoring

Status: lag, stream status, outbox backlog, the internal metrics endpoint, readiness and the status script are implemented (I-08); the other signals are plan.

## Signals

| Signal | Source | Alert (starting thresholds, tune later) |
|---|---|---|
| Indexer lag (ledgers) | `network_latest_ledger − indexer_last_ledger` | warn > 20 (≈100 s), page > 120 (≈10 min) |
| Stream status | `chain_cursors.status` (`gap_from`, `gap_to`, `gap_detected_at` say where and since when; I-06 writes it) | **page on `gap`** |
| Outbox backlog | count of `pending` deliveries older than 1 min | warn > 100 |
| Delivery failures | `failed` deliveries per hour | warn > 5 |
| RPC errors | consecutive failures, failover events | warn on failover |
| API errors | 5xx rate, p95 latency | warn 5xx > 1% |
| DB | connections, replication/lag if any, disk | standard |
| Redis | memory, evictions | warn on evictions (queue loss risk, reconciler covers) |
| Reconciliation | delta ≠ 0 outside the indexing lag | page |
| Auth anomalies | spike in 401s per IP/key prefix | warn |

## Implementation (MVP)

Structured logs and a `/internal/metrics` endpoint (Prometheus text format) on a non-public port; `/health/live` and `/health/ready`. A terminal "status" script prints lag and outbox depth for the demo. A hosted metrics stack is Phase 2.

### What I-08 implemented

**Where the numbers come from.** The indexer writes `chain_cursors` in the same transaction as every page: the cursor, `last_ledger` (the ledger of the last event applied) and `latest_ledger` (the node's tip in the answer of that page). Lag is `latest_ledger − last_ledger`, never below zero. Because the numbers live in Postgres, the API process answers for the indexer and no metrics code runs in the indexer loop. `latest_ledger` is the tip **as of the last page**: it is as fresh as the cursor, which is why the cursor's age is a signal of its own.

**Health of the indexer** (`ok`, `degraded`, `down`, `unknown`):

| Health | When |
|---|---|
| `down` | the stream status is `gap` (the indexer stops there and skips nothing, I-06) |
| `degraded` | lag above `INDEXER_LAG_DEGRADED_LEDGERS` (default 20), or the cursor has not moved for `INDEXER_STALE_AFTER_SECONDS` (default 120) |
| `unknown` | no cursor row yet, no tip stored yet (a row written before the column existed; the next page fills it), or the row cannot be read |
| `ok` | otherwise |

The lag threshold itself is still `ok`: `degraded` is strictly above it. The "page" threshold (> 120 ledgers) is left to the alerting rule that reads `indexer_lag_ledgers`; the application has one threshold.

**`GET /internal/metrics`** (Prometheus text format 0.0.4) is served by a second listener, not by a route of the public server, so the public port cannot serve it whatever a proxy forwards. It is off until `METRICS_PORT` is set (not the public `PORT`; the same value is refused at start) and binds to `METRICS_HOST`, `127.0.0.1` by default. Any other path answers 404 and any other method 405; a failed read answers 503 with no error text. Gauges:

| Gauge | Meaning |
|---|---|
| `indexer_last_ledger` | ledger of the last event applied |
| `network_latest_ledger` | the node's tip when the indexer last read a page |
| `indexer_lag_ledgers` | the difference |
| `indexer_cursor_age_seconds` | seconds since the cursor last moved |
| `indexer_stream_gap` | 1 on an unaccepted gap |
| `indexer_health` | 0 ok, 1 degraded, 2 down, -1 unknown |
| `outbox_pending` | webhook deliveries with status `pending` |
| `outbox_oldest_pending_age_seconds` | age of the oldest of them |

A value that is not known has no sample (only its `# HELP` and `# TYPE` lines): a missing sample is honest, a `0` would read as "caught up". The warn rule of this page, "outbox pending older than 1 min", is `outbox_oldest_pending_age_seconds > 60`.

**Readiness.** `GET /health/ready` gains an `indexer` object (`health`, `lagLedgers`, `lastLedger`, `latestLedger`, `reasons`). It is informational: a lagging, gapped or never-started indexer does **not** turn the status to 503, because the API still serves reads and writes and an orchestrator that pulled it from rotation would make a lagging indexer an outage. Only Postgres and Redis decide the status code. When the indexer's state cannot be read, `indexer.health` is `unknown`, whatever the cause, and the error is logged, never returned.

**The status script.** `node dist/cli/status.js` (`npm run status -w @muxpay/api`; inside compose `docker compose --profile app run --rm --no-deps api node dist/cli/status.js`) prints the indexer's health, ledgers, lag, cursor age and the outbox depth. Exit code 0 healthy, 1 degraded or down, 2 unknown or unreadable.

## Dashboards (post-MVP)

Lag, ingestion rate, payments per hour, delivery success ratio, API latency.
