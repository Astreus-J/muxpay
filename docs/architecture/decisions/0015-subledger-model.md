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

## Manual corrections (P-05)

`reversal` and `adjustment` journals are written by two admin routes, never by the indexer (see the API README, *Manual corrections*).

- An **assignment** (P-07) is a payment status change plus an adjustment: the payment goes `unattributed -> confirmed` with its customer (the one change the P-03 trigger allows to give a payment a customer), and an `adjustment` journal, not a new kind, moves the amount from the vault's unattributed account to the customer. The payment journal stays as it was. It runs under the same payment row lock and the same balance guard as the other corrections, so an assignment and a reversal of one payment run one after the other.
- A **reversal** names its payment (one per payment: `UNIQUE(kind, payment_id)`) and has two postings: it debits the account that holds the payment now (the customer's or the unattributed one) and credits the vault's `reversal_payable` account (what is owed back to the payer). The vault holdings do not move: the money is still in the vault until the refund is sent, and that refund is booked later as a vault movement (I-09), so the holdings agree with the chain at every step (payment, reversal, refund). The payable is not cleared when the refund is booked; clearing it needs the movement to name the reversal it refunds, which is not decided here. The payment row goes to `reversed` in the same transaction, after the row is locked, so a second reversal finds it final.
- An **adjustment** names no payment and no movement. It moves money between a customer's account and the vault's unattributed account and leaves the holdings alone.
- `journals_payment_link` (CHECK) keeps the shapes honest: `payment` and `reversal` journals name a payment, `adjustment` and `movement` journals do not. The database does not tie the payment's status to the existence of its reversal journal (the status trigger of P-03 is a separate fence); the service does both under one lock and the tests pin it.
- A correction that would take more than an account holds is refused (`409`), so a customer or the pool never goes below zero through a correction. The giving account is locked first (`FOR UPDATE`, ids in order).
