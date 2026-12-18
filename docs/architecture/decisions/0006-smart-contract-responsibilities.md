# ADR-0006: Minimal vault contract; no per-customer on-chain state

Status: Proposed · Date: 2026-12-17

## Context
SAC credits the underlying contract and runs no code there (VF-09); without a withdraw function funds are stuck. The id is carried only in the event (VF-05). Muxed values cannot be storage keys (VF-07). Requirement: do not put business logic in contracts.

## Decision
A small Soroban `MuxPayVault`: roles (owner, operator, treasury), owner `withdraw`, operator `sweep` to the fixed treasury, role rotation, getters. No customer, id, or balance per customer on-chain. Attribution, ledger, reconciliation live off-chain. Non-upgradeable in the MVP so the Wasm hash identifies exact behavior. Details: [smart-contract-architecture](../smart-contract-architecture.md).

## Alternatives considered
- **On-chain per-customer balances** (one rival project's approach): provides on-chain auditability but needs a custom entry point the payer must call instead of plain SAC `transfer`, storage per customer, and unpacking the id because muxed keys are forbidden.
- **Custom account contract with `__check_auth`**: smaller code, harder tenant UX for outflows.
- **No custom contract (use an existing smart wallet)**: possible, but ties MuxPay to a third-party contract's guarantees and complicates the operator-constrained sweep.

## Consequences
+ Small audit surface; plain SAC `transfer` from any sender works.
+ Attribution is verifiable by anyone replaying the events.
− Per-customer balances are not provable on-chain, only reconcilable in aggregate against the vault balance.
− Non-upgradeable means a bug requires migration to a new vault.
