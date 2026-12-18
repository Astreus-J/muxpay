# Vision

Status: draft for approval.

## One sentence

MuxPay is developer infrastructure that lets a business on Stellar give every customer a payment address, and then reliably tells the business who paid, how much, and when.

## Where we want to be

A Stellar developer integrates MuxPay in an afternoon:

1. Register a vault contract they own.
2. Call `destinations.create({ customerId })` and receive a `W…` address.
3. Show that address to the customer.
4. Receive a signed webhook, `payment.confirmed`, when the customer pays. Query the customer's payment history through the SDK.

No custom indexer. No memo bookkeeping. No contract per customer. No custody of the business's keys by MuxPay.

## Principles

| Principle | Meaning |
|---|---|
| Non-custodial | MuxPay never holds a tenant's private keys and cannot move tenant funds. The tenant owns the vault. |
| Chain is the source of truth for money; MuxPay is the source of truth for attribution | The vault's on-chain balance is real. The per-customer subledger is bookkeeping derived from events and is always reconcilable to the chain. |
| Idempotent by construction | The same event never produces two accounting effects. Delivery to external systems is at-least-once and documented as such. |
| Minimal on-chain surface | Only what needs on-chain execution lives in the contract. |
| API-first | The OpenAPI contract leads; the SDK and dashboard are clients. |
| Honest status | Features are labeled by development status. We do not advertise what is not built. |

## What MuxPay is not

- Not a wallet, exchange, or custodian.
- Not an anchor (no fiat rails, no SEP-24/31).
- Not a general block explorer or indexer-as-a-service.
- Not a replacement for the Stellar protocol primitives: CAP-84 provides addressing only. Accounting, reconciliation and notifications are MuxPay's own work.

## Long-term (post-hackathon, not promised)

Support for classic `M…` deposits through the same event pipeline, multi-asset and multi-network tenants, payment requests with expected amounts, operator-constrained sweeps, a hosted offering, and a data-lake backfill path. See [roadmap.md](roadmap.md).
