# Competitive Positioning

Evidence base: [ecosystem-analysis.md](../research/ecosystem-analysis.md). We do not claim novelty.

## Positioning statement

For Stellar developers who hold customer funds in Soroban contract accounts, **MuxPay is the service layer** that turns CAP-84 events into reliable per-customer payment records, signed webhooks and a typed SDK, **unlike** one-off vault demos or generic indexers, because it is multi-tenant, non-custodial and idempotent by design.

## Who we are compared against

| Alternative | What it gives | What it lacks for our ICP |
|---|---|---|
| Build in-house | Full control | Weeks of work; replay and idempotency bugs; no webhook reliability |
| Pooled `G…` account + memo / `M…` | Works today; wallet support is mature | Does not work for contract accounts: a contract invocation carries no memo (VF-08) |
| Single-merchant vault projects in this hackathon (`EstebanNahuelok/Muxpay`, `memekt511-a11y/muxpay`, `Cryptojigi/muxpay`) | On-chain vault logic; some event-driven books | Single-tenant, no API-key model, no SDK/webhook pipeline as presented in their READMEs |
| Generic indexers (Mercury, Goldsky Turbo, Alchemy, OBSRVR, Galexie) | Raw data, ETL | You still write attribution, ledger, reconciliation, webhooks |
| Anchor Platform observer | Memo-based payment matching for anchors | Anchor-shaped; no contract addresses; no customer subledger |

## What is easy to copy vs what lasts

| Capability | Copy difficulty | Durable value |
|---|---|---|
| `W…` derivation, vault contract | **Easy** (hours; open examples exist) | Low. Table stakes. |
| Event parser | Easy | Low |
| Basic REST API and SDK | Easy–medium | Low alone; DX polish compounds |
| **Idempotent, resumable multi-tenant indexer** with gap detection | Medium–hard | **High**: the part teams get wrong |
| **Append-only subledger tied to chain evidence**, with reconciliation | Medium–hard | **High**: auditability, finance trust |
| **Webhook pipeline**: outbox, signing, retries, delivery log | Medium | Medium–high |
| **Operational trust**: non-custodial design, documented threat model, replay evidence | Hard (credibility) | **High** over time |
| Network effects (sender helpers, wallet integrations) | Hard | Potentially high; post-MVP |

## Differentiation strategy

1. **Reliability as the product.** Make idempotency and replay visible and testable: the demo kills the indexer mid-run and shows no duplicates.
2. **Developer-first.** TypeScript SDK, OpenAPI, signed webhooks with a verification helper, copy-pasteable quickstart.
3. **Non-custodial by architecture.** MuxPay cannot move funds; say so and prove it in the threat model.
4. **Honest scope.** Label status per feature; no unverified claims.
5. **What was measured about senders (R-04).** js-stellar-sdk 17.3.0 or later and stellar-cli 30.1.0 pay a `W…` on testnet (17.2.1 and 16.4.1 do not). Freighter 5.55.0's source handles a `W…`, but we did not run it, and no other wallet was tested, so we say "programmatic payers first" and do not say "wallets".
6. **Path beyond CAP-84.** Same pipeline serves `M…` and memo deposits later (H-04), so the product is not hostage to `W…` wallet adoption.

## Messaging to avoid

"First", "only", "production-ready", "audited", "mainnet-ready", "solves wallet compatibility".

## How the demo should position us against same-hackathon projects

Show, side by side with the vault, what the vault alone cannot: a second tenant isolated from the first, an SDK call, a signed webhook, a forced restart with zero duplicates, and a reconciliation answer.
