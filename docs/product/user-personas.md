# Users, Segments and ICP

## Segment assessment

Not all segments are equally good first customers. Scored on fit with what MuxPay does today (contract-account deposits identified by `W…`).

| Segment | Role relative to MuxPay | Fit now | Reason |
|---|---|---|---|
| **Stellar developers building a payments product** (fintech startups, B2B payment apps) | Buyer and user | **High** | They control the stack, can send programmatic `transfer` calls, and feel the indexer and webhook burden. |
| Businesses receiving stablecoin payments (SaaS, marketplaces with Stellar checkout) | Buyer | Medium | Real need, but they integrate through a developer; sender wallet support is a constraint (TR-01). |
| Payment providers / PSPs on Stellar | Buyer | Medium | Strong fit, longer sales and compliance cycle. |
| Marketplaces | Buyer | Medium | Per-seller or per-buyer addresses fit; volume uncertain. |
| Exchanges | Buyer | Low for now | Already run pooled `G…` + memo/`M…` at scale; need proof of liabilities, compliance, throughput. Later segment. |
| Wallet providers | **Sender**, not buyer | Low | They need to *send to* `W…`, which makes them an ecosystem dependency rather than a customer. |

## Initial ideal customer profile (ICP)

> A small engineering team (2–15 people) building a stablecoin payment product on Stellar, who receives payments from many end users or businesses into Soroban contract accounts, and who would otherwise spend weeks building an event indexer, a ledger and webhooks.

Signals: they already use `@stellar/stellar-sdk`; their payers are programmatic or contract accounts; they have asked "how do I tag a payment from a contract?".

## Personas

### P1. Priya, backend engineer at a Stellar payment startup (primary)

- Needs: per-customer deposit addresses, reliable attribution, webhooks to her order system, replay-safe processing.
- Pain: wrote a poller once; it double-credited after a restart.
- Success: integrates in a day; trusts the numbers; can show finance a reconciliation.
- Objections: "Will you hold my keys?" (no). "What if you go down?" (the vault is hers; events are on-chain and replayable).

### P2. Marcus, technical founder of a marketplace (secondary)

- Needs: each seller or buyer gets an address; payout and settlement records.
- Pain: no time for infrastructure; wants an API and a dashboard.
- Success: sees payments appear live in a dashboard.

### P3. Elena, finance/operations at the tenant (influencer)

- Needs: a reconcilable record: what came in, from whom, what remains in the vault.
- Pain: cannot tie on-chain balance to customers.
- Success: a reconciliation report that either matches or names the difference.

### P4. Dev, payer integrator (ecosystem role)

- A wallet or application developer who must send to `W…`. Needs a documented, copy-pasteable `transfer` example. MuxPay provides a sender helper in the SDK for this reason.

## Who we are explicitly not designing for (yet)

Retail customers paying from consumer wallets, regulated anchors needing SEP-24/31, and high-frequency exchange deposit flows.
