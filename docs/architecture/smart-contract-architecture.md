# Smart Contract Architecture

Status: design. Language: Rust, `soroban-sdk` 30.0.0 (VF-13), target `wasm32v1-none`.

## Why a contract exists at all

CAP-84 gives an address format; the SAC credits the underlying `C…` and **runs no code in it** (VF-09). Funds credited to a contract that has no withdraw function are unrecoverable. So the minimum on-chain component is a **custody contract with a controlled exit**. Nothing else needs to run on-chain.

## What the contract does not do

- It does not know customers, ids or balances per customer. Attribution is off-chain (ADR-0006, ADR-0008).
- It has no hook on receive (impossible with SAC).
- It does not use muxed values as storage keys (forbidden, VF-07).
- It does not custody on behalf of MuxPay: it is owned by the tenant.

## `MuxPayVault` interface (planned)

| Function | Auth | Behavior |
|---|---|---|
| `init(owner, operator, treasury)` | none, callable once | Stores roles. Fails if already initialized. |
| `withdraw(token, to, amount)` | `owner` | Transfers `amount` of `token` from the vault to `to`. |
| `sweep(token, amount)` | `operator` | Transfers `amount` to the stored `treasury`. Destination fixed. |
| `set_operator(new)` | `owner` | Rotates operator. |
| `set_treasury(new)` | `owner` | Changes sweep destination. |
| `owner()`, `operator()`, `treasury()`, `version()` | none | Getters. |

Events: `Withdrawn { token, to, amount }`, `Swept { token, amount }`, `OperatorChanged`, `TreasuryChanged`. (These help reconciliation; the SAC `transfer` event from the vault already shows outflows.)

Storage: instance storage with `Owner`, `Operator`, `Treasury`, `Version` keys. Keys are plain enum variants; addresses are **values**.

## Design rules

1. Checks-effects-interactions; authorize first with `require_auth()`.
2. Reject non-positive amounts.
3. `to` in `withdraw` is `Address`, not `MuxedAddress`, because the SAC `transfer` destination for outflows is a normal account or contract.
4. No upgrade function in the MVP (immutable code makes the code-hash verification meaningful).
5. TTL/rent: extend instance TTL on every call; document the rent responsibility of the owner (open question Q-06).
6. Reentrancy: no external call before state change; the only external call is the token `transfer`.

## Verification by MuxPay

When a tenant registers a vault, MuxPay reads the contract instance via `getLedgerEntries`, extracts the Wasm hash, and compares it with the allow-list `MUXPAY_VAULT_WASM_HASHES`. Unknown hash is rejected unless `ALLOW_UNVERIFIED_VAULTS=true` (dev only). This stops registration of contracts that cannot be trusted to hold funds the tenant believes are recoverable.

## Alternatives considered

| Alternative | Why not (MVP) |
|---|---|
| Custom account contract with `__check_auth` (owner signs auth entries) | Fewer functions, but tenants must sign Soroban auth entries correctly for every outflow; higher integration burden; harder to constrain an operator. Revisit post-MVP. |
| On-chain per-customer balance in the vault (`deposit()` entry point) | Needs payers to call the vault rather than the plain SAC `transfer`; storage cost per customer; muxed keys are forbidden so ids must be unpacked. Better handled off-chain and reconcilable. Optional later for non-SAC tokens (C-07). |
| One contract per customer | Deployment and rent cost. This is what CAP-84 removes. |
| Shared vault for all tenants | MuxPay would control pooled funds: custodial. Rejected (ADR-0013). |

## Test plan

Unit tests with `soroban-sdk` testutils: auth required for each privileged call; `init` twice fails; sweep goes only to treasury; amount ≤ 0 rejected; operator rotation. Property tests for balance conservation (P2). Testnet deploy script verifies Wasm hash equals build output.

## Known unknowns

Behavior with `AUTH_REQUIRED` assets (E-02); TTL strategy (Q-06); gas/resource budget of `sweep` (measure in C-04).
