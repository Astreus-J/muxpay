# Monitoring

Status: plan.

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

## Dashboards (post-MVP)

Lag, ingestion rate, payments per hour, delivery success ratio, API latency.
