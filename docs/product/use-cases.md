# Use Cases

Each use case lists the MVP status. "Supported" means in the MVP scope; nothing here is built yet.

| ID | Use case | Actor | Description | MVP |
|---|---|---|---|---|
| UC-01 | Per-customer deposit address | Fintech backend | Give each customer a stable `W…` address on one shared vault. | Yes |
| UC-02 | Payment notification | Tenant server | Receive a signed webhook when a customer's payment is final. | Yes |
| UC-03 | Customer payment history | Tenant server / support | Query every payment for a customer with chain references. | Yes |
| UC-04 | Safe replay | Operator | Re-ingest a ledger range without creating duplicates. | Yes |
| UC-05 | Unattributed deposit capture | Operator | Detect and list deposits that match no customer. | Yes |
| UC-06 | Vault reconciliation | Finance | Compare vault balance to attributed totals. | P1 |
| UC-07 | Invoice settlement | Marketplace | Match a payment to an expected amount (paid, partial, overpaid). Spec: [payment-requests](../architecture/payment-requests.md). | No (P2) |
| UC-08 | Reversal | Operator | Reflect a clawback or manual correction through compensating entries. | Clawback P1; manual P2 |
| UC-09 | Classic pooled-account deposits | Exchange | Same pipeline for `M…` and memo deposits. | No (P3) |
| UC-10 | Sweep to treasury | Operator | Vault `sweep` from operator to treasury; MuxPay records it. | Contract P0, recording P2 |
| UC-11 | Live monitoring | Support | Dashboard feed of incoming payments. | P1 |

## Preconditions common to all

- Protocol 30 network (testnet or mainnet).
- Asset is a SAC and the vault is authorized for it if the asset requires authorization (VF-10).
- Payer can invoke the SAC `transfer` with a `W…` destination using an SDK at or above the minimum versions (VF-11).
