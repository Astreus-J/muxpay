# Incident Response

Status: plan; applies to the demo and any later environment.

## Severity

| Sev | Definition | Examples | Target response |
|---|---|---|---|
| 1 | Money or secrets at risk | Wrong customer credited; cross-tenant leak; exposed secret; unbalanced ledger | Immediate |
| 2 | Ingestion or notification broken | Indexer in `gap`; deliveries failing; RPC down | Within 1 h |
| 3 | Degraded | High lag, elevated errors | Same day |

## First 15 minutes

1. **Stop the bleeding**: for Sev 1 pause the indexer (`systemctl`/`docker compose stop indexer`) and disable affected endpoints or keys. The chain keeps recording; nothing is lost while paused within retention.
2. **Preserve evidence**: save logs, database snapshot, the affected `raw_events` and journals. Do not edit rows.
3. **Assess**: scope (tenants, assets, ledger range), cause hypothesis, whether secrets are involved.
4. **Communicate**: tell affected tenants what happened, what is affected, what to do. No speculation.

## Playbooks

| Incident | Steps |
|---|---|
| **Exposed secret** (API key, pepper, encryption key, demo key) | Rotate first. API key: revoke, issue new. Webhook secret: rotate endpoint secret. Pepper/encryption key: schedule re-issue and re-encrypt. Search logs for use of the leaked secret. If a vault key (tenant-side) is involved: the tenant calls `set_operator` / moves funds to a new vault. |
| **Wrong attribution** | Pause indexer. Identify the rule that misattributed (parser, destination mapping). Post `reversal` + corrective `adjustment` journals; never delete. Add the case to fixtures. Notify tenants of corrected webhook events. |
| **Duplicate ledger effect** | Should be impossible by constraints; if observed, treat as Sev 1, find which constraint was missing, correct with reversal, add test. |
| **Indexer `gap`** | The stream is stopped and nothing was skipped (`chain_cursors.status = 'gap'`; the log says `GAP`). Decide: (1) point `STELLAR_RPC_URLS` at a node with a longer window and restart, and the stream goes on from the same cursor; or (2) backfill from a data source (I-10); or (3) give the ledgers up: `docker compose stop indexer`, then `node dist/cli/accept-gap.js --to <ledger> --operator <your name> --reason <why>` with a ledger well inside the node's window (see `gap_from` and `gap_to` in `chain_cursors`), then start the indexer. Option 3 is on the record in `gap_acceptances`. Run reconciliation after it: payments in the skipped ledgers were not seen. |
| **Cross-tenant data exposure** | Revoke implicated keys, identify queries lacking tenant scoping, patch, add test, notify affected tenants. |
| **Webhook spoofing report** | Confirm signature verification on the tenant side; rotate endpoint secret; review recent deliveries. |
| **RPC outage** | Fail over; if all down, wait; verify no gap when restored. |

## After

Write a short post-incident note in `docs/operations/incidents/` (what, impact, timeline, root cause, fix, prevention, tests added). No blame.

## Contacts

Owner contact and escalation path are to be filled by the project owner before any non-demo use (open question Q-07).
