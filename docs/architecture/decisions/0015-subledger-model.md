# ADR-0015: Append-only balanced journal subledger

Status: Proposed · Date: 2026-12-17

## Context
We must record payments and per-customer totals without confusing them with the chain balance, keep immutable history, and support reconciliation. MuxPay records payments and attribution, and maintains **attributed balances**, not spendable bank balances.

## Decision
A small double-entry journal: `accounts`, `journals`, `postings` (signed amounts, `SUM = 0` per journal enforced by a deferred constraint, rows immutable by trigger). Account types: `VAULT_HOLDINGS`, `CUSTOMER`, `UNATTRIBUTED`. A payment posts one journal. Corrections are new journals (`reversal`, `adjustment`). Payment status: `confirmed`, `unattributed`, `reversed`. A confirmed payment is final at ledger close (A-01); there is no `pending` status unless E-03 invalidates A-01.

Reconciliation compares `VAULT_HOLDINGS` with the on-chain vault balance and reports `matched` or a delta together with the indexed ledger. Known outflows are already in `VAULT_HOLDINGS` (I-09): a fourth account type, `VAULT_OUTFLOWS`, is the other side of a vault movement (a `withdraw`, a `sweep`, a burn or a clawback), so the holdings fall and no customer's balance does. A movement posts one journal of kind `movement`. Implemented in P-04: the chain balance is read after the books, at the latest ledger, and the answer carries both ledgers; see `docs/api/README.md`, *Reconciliation*.

## Alternatives considered
- **Single `payments` table with a running balance column**: simple, but mutable balances invite lost updates and cannot prove history.
- **Event sourcing from `raw_events` only**: pure and replayable, but slow for balance queries without a projection, which is what the journal is.
- **Full chart of accounts with fees, FX**: unnecessary for single-asset attribution.

## Consequences
+ Auditable, balanced, replay-safe; reconciliation has a well-defined left side.
− More tables and triggers than a naive design; needs tests (P-01, Q-02).
− The subledger says nothing about funds actually in the vault; only reconciliation does.
