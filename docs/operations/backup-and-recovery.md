# Backup and Recovery

Status: plan.

## What matters

| Data | Recoverable from chain? | Backup priority |
|---|---|---|
| `raw_events`, `payments`, ledger tables | **Partly**: only within RPC retention (≈7 days) or via a data lake | High |
| Tenants, API key hashes, customers, destinations, vault registry | No | **Critical** (destinations map ids to customers; losing them loses attribution) |
| Webhook endpoints and secrets (encrypted) | No | High |
| Delivery state | Re-derivable from outbox | Medium |
| Redis | Rebuildable (reconciler re-enqueues) | Low |

## Policy (targets)

- PostgreSQL: daily full backup plus WAL archiving where available; retain 14 days (demo: manual `pg_dump` before each rehearsal).
- Backups encrypted; the encryption key is stored separately from the backup.
- Restore drill before any mainnet use: restore into a clean instance, run migrations check, run reconciliation.
- `APP_ENCRYPTION_KEY` and `API_KEY_PEPPER` are backed up separately in the secret manager; losing them makes webhook secrets and API keys unrecoverable.

## Recovery scenarios

| Scenario | Procedure |
|---|---|
| Lost Redis | Restart; reconciler re-enqueues due deliveries |
| Lost database, backup available | Restore; restart indexer from restored cursor; overlap is idempotent; run reconciliation |
| Lost database, no backup, vault history < retention | Rebuild: re-register vaults and destinations from tenant records (tenants hold their `externalId` ↔ `W…` mapping via API responses), start indexer from the vault's `registered_from_ledger`. Attribution of ids not mapped is `unattributed` |
| Lost database, no backup, history > retention | Backfill from a data lake (Phase 2); otherwise permanent loss of attribution detail; chain funds unaffected |
| Corrupted ledger rows | Never edit; add `reversal`/`adjustment` journals; rebuild projections from `raw_events` if needed |

## Honest limit

Until a data-lake backfill exists, backups are the only protection against attribution loss older than the RPC window.
