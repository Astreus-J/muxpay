# ADR-0008: Payment identification model

Status: Proposed · Date: 2026-12-17

## Context
A payment is identified by `(vault contract, to_muxed_id)`. The `W…` address is a pure encoding of that pair (VF-03). A given id must map to exactly one customer within a vault.

## Decision
- One **vault per tenant** (per network); MuxPay never operates a shared pooled vault.
- Mux ids allocated by MuxPay from a per-vault counter (`vault_mux_counters`), starting at 1, strictly increasing, unique per vault, never reused even if a destination is retired.
- `W…` derived with `encodeMuxedContractAddress(vault, id)` and stored with the destination.
- A destination belongs to one customer. A customer may have several destinations (for example per invoice later).
- Transfers into the vault with no id, or an unknown id, are recorded as `unattributed`.

## Alternatives considered
- **Tenant-chosen ids**: invites collisions and leaks tenant semantics on-chain; MuxPay allocates instead, tenant maps via `externalId`.
- **Random 64-bit ids**: hides volume; still public once the address is shared; harder to debug. Sequential ids chosen for the MVP; the id is public anyway.
- **Shared MuxPay vault for all tenants**: custodial; rejected (ADR-0013).
- **`M…` accounts (CAP-67) first**: wider wallet support, but does not serve contract accounts; kept as P3 on the same pipeline (H-04).

## Consequences
+ Trivial, deterministic identification, replay-safe.
− Id guessability is irrelevant for security (attribution is by on-chain facts) but reveals customer count to anyone inspecting addresses; accepted.
