# Problem Statement

## The situation

A company receives stablecoin payments on Stellar from thousands of customers. It holds funds in a **single** address because one address per customer is operationally unmanageable. Everything the business needs sits on top of that single balance:

- Which customer paid?
- How much, in which asset, in which transaction?
- Is the payment final?
- Which invoice or order does it settle?
- Has our system already processed this payment?
- If our service was down for six hours, did we miss payments?
- How do we tell another system that a payment arrived?

## How it is solved today

| Approach | Weakness |
|---|---|
| Shared `G…` account plus **memo** per customer | Works for classic accounts. A transaction that invokes a contract must use `MEMO_NONE`, so contract-based payers cannot tag a payment at all (stellar-docs, VF-08). Users also forget or mistype memos. |
| **Muxed accounts** `M…` (CAP-67) | Solves tagging for `G…` accounts. Does not help when the business holds funds in a contract account. |
| **One contract per customer** | Deployment cost, storage rent, operational sprawl. |
| Home-grown indexer + database | Every team re-implements event ingestion, cursoring, replay, deduplication, reconciliation, webhooks. Most get replay and idempotency wrong the first time. |

## What CAP-84 changes, and what it does not

CAP-84 lets a contract address carry a 64-bit id (`W…`). A payer calls the Stellar Asset Contract `transfer` to that address; the id appears in the event as `to_muxed_id`.

It does **not** provide customer accounts, balances per customer, an event pipeline, reconciliation, or notifications. The id is not recorded on the ledger. Everything above must be built by the receiver.

## The problem MuxPay solves

> Turn on-chain `transfer` events carrying a multiplexing id into reliable, auditable, per-customer payment records and notifications, without every Stellar application building its own payment infrastructure.

## Who feels it most

Teams that already decided to hold customer funds in a Soroban contract account (or are about to) and need attribution that survives restarts, retries and RPC outages. See [user-personas.md](user-personas.md).

## Success looks like

- A payment to a customer's `W…` is attributed to that customer without human intervention.
- Replaying the same ledger range twice yields identical records and zero extra ledger entries.
- A tenant can prove that `sum(attributed payments) − sweeps` equals the vault's on-chain balance, or see exactly where it does not.
