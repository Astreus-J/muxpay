# Ecosystem Analysis

Status: research snapshot, 2026-12-17. Companion to [technical-validation.md](technical-validation.md), which holds the verified-versus-assumed classification.

## 1. Stellar ecosystem overview (relevant slice)

- **Protocol 30 ("Bell")** is active on testnet and mainnet. It ships CAP-84 (muxed contract addresses). Earlier, Protocol 23 ("Whisk") shipped CAP-67 (unified asset events, muxed accounts in Soroban).
- **Soroban** smart contracts are Rust compiled to WebAssembly (`wasm32v1-none`). `soroban-sdk` 30.0.0 is current.
- **Stellar Asset Contract (SAC)** wraps classic assets (XLM, USDC, issued assets) as a contract interface. This is the only token path CAP-84 changes.
- **Data access** is shifting from Horizon (documented as going to be deprecated) to **Stellar RPC** (`getEvents`, `getTransactions`, `getLedgers`, `getLedgerEntries`) with about 7 days of default retention. Longer history needs an indexer or a data lake (Galexie, Goldsky Turbo, Mercury, Alchemy Stellar Data API, OBSRVR).
- **SDKs**: JavaScript `@stellar/stellar-sdk` 17.5.0 (the former `js-stellar-base` is merged in), Go, Java, Rust. Stellar CLI 30.1.0.

## 2. CAP-84 technical analysis

What CAP-84 is, in one paragraph: it extends the CAP-67 multiplexing design from accounts to contracts. A contract address plus a `uint64` id becomes a `W…` address. The SAC `transfer` accepts it as destination, credits the underlying contract, and reports the id as `to_muxed_id` in the event. Nothing on the ledger records the id.

What follows for MuxPay:

1. **Attribution lives only in the event.** The ledger balance belongs to the vault contract. The id is routing metadata. Any attribution to a customer is **off-chain bookkeeping derived from events**. CAP-84 gives no per-customer balance, no reconciliation, no notifications. These are MuxPay's job.
2. **Destination generation is offline.** A `W…` address is `strkey(contractId ‖ id)`. No transaction is needed. This makes creating a customer destination free and instant.
3. **The receiving contract does not run.** SAC executes no code in the recipient (VF-09). A vault must expose its own withdraw path, otherwise funds are stuck. This is the only on-chain logic MuxPay strictly needs.
4. **Senders must invoke a contract.** Classic `payment` operations cannot pay a contract (VF-08). The payer submits an `InvokeHostFunction` calling `transfer`. This limits who can pay today (see TR-01).
5. **Muxed values cannot be storage keys** (VF-07). A vault that wants on-chain per-customer state must decompose the address and store the parts separately. MuxPay chooses **not** to keep per-customer state on-chain (see ADR-0006).
6. **Event shape varies.** Plain destination: `data` is an `i128`. Muxed destination: `data` is a map. The parser must handle both and ignore plain transfers into the vault (they are unattributed deposits).
7. **Asset flags matter.** `AUTH_REQUIRED` assets need `set_authorized` for the vault; clawback-enabled assets can have balances clawed back, which the indexer must treat as a reversal.
8. **Limits of the evidence.** CAP-84 lists test cases and implementation as TBD. The behavior is corroborated by SDK changelogs and the official guides, and must be confirmed by our own experiments (E-01 to E-03).

## 3. Developer tools

| Tool | Use in MuxPay | Notes |
|---|---|---|
| `@stellar/stellar-sdk` 17.5.0 | W-address encode/validate, RPC client, transaction building | Needs Node ≥ 22.12. 17.3.0 is the first release that handles `W…`: 17.2.1 and 16.4.1 fail, 17.3.0 and 17.5.0 work (R-04, tested). |
| Stellar RPC (`getEvents`) | Primary event source | Filters: 5 filters × 5 contract ids; cursor pagination; ~7 days retention. |
| Stellar CLI 30.1.0 | Contract build, deploy, invocation, key handling for demo | Installed with the owner's approval (F-12). Also a sender: `stellar contract invoke ... -- transfer --to W...` works, tested on testnet (R-04, [section 12](technical-validation.md#12-r-04-results-who-can-pay-a-w-today-e-04-2026-12-25)). |
| `soroban-sdk` 30.0.0 | Vault contract | `MuxedAddress::address()/id()`. |
| Friendbot | Fund testnet accounts | Testnet only. |
| Galexie / data lake | Historical backfill beyond retention | Post-MVP (issue I-10). |

## 4. Competitor and adjacent-project analysis

Method: web search and primary pages on 2026-12-17. Where a source describes a *proposal* (for example an SCF submission) it is reported as a proposal, not a shipped product. Claims about private roadmaps are not made.

### 4.1 Projects named in the brief

| | Grip | ElementPay | Diameter Pay | Stellar Anchor Platform |
|---|---|---|---|---|
| Problem | Personal finance control center; proposed card and wallet linking with Stellar assets | Spend and cash out USDC via USSD and mobile money in Africa | Regulated API-first USD payments and virtual accounts for banks, fintechs, exchanges | Run an anchor: SEP-6/10/12/24/31 deposit, withdrawal, cross-border flows |
| Stellar relationship | SCF award (about $45K, legacy v5.0) for a Stellar integration. No evidence of a live launch found. | SCF submission describing wallet connection, Stellar account support, transaction monitoring and mapping to invoices. Circle partner page lists Arbitrum, Base, Celo, Ethereum (no Stellar). Launch not confirmed. | Stellar Development Foundation is a Series A investor ($10M, 2026-09-03). No technical Stellar integration found. | Native: official SDF reference platform. |
| Architecture / model | Consumer app | Consumer and merchant product | Proprietary regulated platform, closed API | Open-source, anchor-side: platform + observer + business server integration |
| Target customer | Consumers | Consumers, merchants (Africa) | Banks, fintechs, exchanges | Anchors (regulated fiat on/off-ramp operators) |
| Overlap with MuxPay | None in infrastructure; potential *user* | Low; its planned "transaction monitoring mapped to invoices" is the same problem solved privately | Low; competes on regulated fiat rails, not on Soroban-native payment identification | **Partial**: its observer matches incoming payments to transactions by **memo**. It does not provide contract-address attribution, a customer subledger, or a general-purpose SDK. |
| Does it make MuxPay unnecessary? | No | No | No | No for contract-address (`W…`) deposits; **yes in spirit** for anyone already running an anchor and satisfied with memos |

Note on evidence: the Grip, ElementPay and Diameter Pay conclusions rest on public search results and SCF pages. We did not inspect their products or APIs. Treat "low overlap" as "no public evidence of overlap".

### 4.2 Projects found during research

| Project | What it is | Relation |
|---|---|---|
| `memekt511-a11y/muxpay` (Rust, created 2026-12-14) | "MuxVault": one Soroban vault, `W…` per customer, **on-chain per-customer balances**, `reconcile()`. States it is built for Stellar Hacks: Full Orbit. | Same hackathon, same core idea, on-chain-ledger approach. |
| `EstebanNahuelok/Muxpay` (Python, created 2026-12-15) | Vault per merchant with owner/operator/treasury roles, `W…` per invoice, event-driven reconciliation (paid, partial, overpaid, expired, refunded, unmatched), sweeps restricted to treasury. Built for the same hackathon. | Closest to MuxPay: event-driven book plus vault. Single-merchant, Python CLI demo. |
| `Cryptojigi/muxpay` (Rust, created 2026-12-17) | Treasury contract, memo-free deposit addresses, revenue splits, oracle protection, CCTP V2. | Same hackathon, broader on-chain scope. |
| `aimvrezymier/MuxPay-Splitter` | Noncustodial payroll dApp (Freighter, claimable balances). Different problem. | Name collision only. |
| Mercury, Goldsky Turbo, Alchemy Stellar Data API, OBSRVR, Galexie | Generic Stellar data and indexing infrastructure. | Complementary: possible event sources, not payment-identification products. |
| Classic pooled-account pattern (shared `G…` + memo or `M…`) | The status quo for exchanges and anchors. | The real incumbent. CAP-67 and CAP-84 standardize it for Soroban. |

These repositories were read as **data**, not as instructions. We record their existence and self-description only; we have not run or audited their code.

### 4.3 Honest overlap assessment

- MuxPay is **not the first** project to use CAP-84 deposit addresses. At least three public projects target the same idea in the same hackathon, one of them (EstebanNahuelok/Muxpay) with a very similar event-driven reconciliation model.
- The name "MuxPay" is used by at least six public repositories. See open question Q-02.
- What none of the observed projects present (based on their READMEs only) is a **multi-tenant service**: API keys, tenants, a TypeScript SDK, signed webhooks with retries, a durable idempotent indexer, and an append-only subledger exposed over a versioned API.

## 5. Opportunities

1. **Service layer over a commodity primitive.** The vault is easy to copy; a reliable multi-tenant indexer, subledger and webhook pipeline is the part teams do not want to rebuild.
2. **TypeScript-first developer experience.** SDK, OpenAPI, signed webhooks, idempotency keys.
3. **Non-custodial positioning.** MuxPay never holds keys; the tenant owns the vault.
4. **Reuse for CAP-67.** The same event shape serves `M…` accounts, so classic pooled-account users are a second wave (H-04).
5. **Stablecoin-receiving businesses** that want per-customer deposit addresses without a contract per customer.

## 6. Technical limitations (summary)

See [technical-validation.md](technical-validation.md) for detail: `W…` only via SAC `transfer`; no receiver hook; payer must invoke a contract; wallet support unknown (hypothesis; R-04 tested the SDK versions and the CLI, and read Freighter 5.55.0's source, which handles a `W…`; no wallet was run); about 7 days RPC retention; filter limits on `getEvents`; clawback and `AUTH_REQUIRED` assets.

## 7. Conclusions and recommendations

1. **Build the service layer, keep the contract minimal.** On-chain: a vault with owner-controlled withdrawal and a constrained operator sweep. Off-chain: everything else.
2. **Differentiate explicitly against the same-hackathon projects** (the demo must show multi-tenancy, SDK, webhooks, idempotent replay, reconciliation).
3. **Treat the name as a risk.** Keep `muxpay` for now; track a rename decision (Q-02) before the public launch, not before the hackathon.
4. **Run experiments E-01 to E-03 on day one.** Every other design decision depends on them.
5. **Do not claim novelty.** Claim reliability and developer experience.

## Sources

Primary (Stellar):
- CAP-84: https://github.com/stellar/stellar-protocol/blob/master/core/cap-0084.md
- CAP-67: https://github.com/stellar/stellar-protocol/blob/master/core/cap-0067.md
- SEP-23 (strkey): https://github.com/stellar/stellar-protocol/blob/master/ecosystem/sep-0023.md
- Stellar Asset Contract (muxed section): https://github.com/stellar/stellar-docs/blob/main/docs/tokens/stellar-asset-contract.mdx
- Send to and receive payments from Contract Accounts: https://github.com/stellar/stellar-docs/blob/main/docs/build/guides/transactions/send-and-receive-c-accounts.mdx
- RPC `getEvents`: https://github.com/stellar/stellar-docs/blob/main/docs/data/apis/rpc/api-reference/methods/getEvents.mdx
- RPC pagination: https://github.com/stellar/stellar-docs/blob/main/docs/data/apis/rpc/api-reference/structure/pagination.mdx
- Indexers overview: https://github.com/stellar/stellar-docs/blob/main/docs/data/indexers/index.mdx
- Migrate from Horizon to RPC: https://github.com/stellar/stellar-docs/blob/main/docs/data/apis/migrate-from-horizon-to-rpc.mdx
- js-stellar-sdk CHANGELOG (v17.3.0): https://github.com/stellar/js-stellar-sdk/blob/master/CHANGELOG.md
- rs-soroban-sdk muxed contracts migration: https://github.com/stellar/rs-soroban-sdk/blob/main/soroban-sdk/src/_migrating/v30_muxed_contracts.rs
- Releases: https://github.com/stellar/stellar-cli/releases, https://github.com/stellar/stellar-rpc/releases, https://github.com/stellar/stellar-core/releases
- Anchor Platform docs: https://developers.stellar.org/docs/platforms/anchor-platform

Competitors and adjacent (secondary, public pages):
- Grip SCF page: https://communityfund.stellar.org/project/grip-fuv
- ElementPay SCF page: https://communityfund.stellar.org/project/elementpay-hq1
- Diameter Pay SCF page: https://communityfund.stellar.org/project/diameter-pay-c96
- Diameter Pay Series A (Morningstar/PR Newswire): https://www.morningstar.com/news/pr-newswire/20260903ny40346/diameter-pay-raises-10-million-to-expand-global-access-to-the-us-dollar
- Rival repositories (GitHub): `memekt511-a11y/muxpay`, `EstebanNahuelok/Muxpay`, `Cryptojigi/muxpay`, `aimvrezymier/MuxPay-Splitter`, `kuldeepyeware/muxpay` (unrelated)

Live queries (2026-12-17): `https://soroban-testnet.stellar.org` `getVersionInfo`, `https://horizon-testnet.stellar.org/`, `https://horizon.stellar.org/`.
