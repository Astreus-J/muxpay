# Smart Contract Architecture

Status: implemented in `contracts/vault` (C-03; the unit tests are C-04 and the property tests C-08). Language: Rust, `soroban-sdk` 30.0.0 (VF-13), target `wasm32v1-none`.

## Why a contract exists at all

CAP-84 gives an address format; the SAC credits the underlying `C…` and **runs no code in it** (VF-09). Funds credited to a contract that has no withdraw function are unrecoverable. So the minimum on-chain component is a **custody contract with a controlled exit**. Nothing else needs to run on-chain.

## What the contract does not do

- It does not know customers, ids or balances per customer. Attribution is off-chain (ADR-0006, ADR-0008).
- It has no hook on receive (impossible with SAC).
- It does not use muxed values as storage keys (forbidden, VF-07).
- It does not custody on behalf of MuxPay: it is owned by the tenant.

## `MuxPayVault` interface

| Function | Auth | Behavior |
|---|---|---|
| `init(owner, operator, treasury)` | none, callable once | Stores roles. `AlreadyInitialized` if called again. |
| `withdraw(token, to, amount)` | `owner` | Transfers `amount` of `token` from the vault to `to`. |
| `sweep(token, amount)` | `operator` | Transfers `amount` to the stored `treasury`. The destination is not a parameter. |
| `set_operator(new)` | `owner` | Rotates operator. |
| `set_treasury(new)` | `owner` | Changes sweep destination. |
| `owner()`, `operator()`, `treasury()`, `version()` | none | Getters. The three roles fail with `NotInitialized` before `init`. |

Every function that acts (`withdraw`, `sweep`, `set_operator`, `set_treasury`) fails with `NotInitialized` before `init`, then checks the signature of the role it needs, then the amount.

Errors, numbered because callers decode them: `AlreadyInitialized` 1, `NotInitialized` 2, `InvalidAmount` 3 (zero or negative amount). A transfer the token refuses (not enough balance, an unauthorized trustline) aborts the whole call with the token's own error.

Events (published after the transfer or the change, so a failed call publishes none). They help reconciliation; the SAC `transfer` event from the vault already shows outflows, and I-09 books those.

| Event | Topics | Data (a map) |
|---|---|---|
| `withdrawn` | name, `token` | `to`, `amount` |
| `swept` | name, `token` | `amount` |
| `operator_changed` | name | `old`, `new` |
| `treasury_changed` | name | `old`, `new` |

Storage: instance storage with `Owner`, `Operator`, `Treasury` keys. Keys are plain enum variants; addresses are **values**. `version()` returns a constant (`1`); it is bumped when the storage layout or the authorization model changes, and is not stored.

## Design rules

1. Checks-effects-interactions; authorize first with `require_auth()`.
2. Reject non-positive amounts.
3. `to` in `withdraw` is `Address`, not `MuxedAddress`, because the SAC `transfer` destination for outflows is a normal account or contract.
4. No upgrade function in the MVP (immutable code makes the code-hash verification meaningful).
5. TTL/rent (Q-06, adopted in C-03): every call that changes state (`init`, `withdraw`, `sweep`, `set_operator`, `set_treasury`) renews the instance when fewer than 30 days are left, to 90 days (a day is 17 280 ledgers; the network allows about 365). Getters stay read-only. A call that fails renews nothing, because its changes are rolled back. The vault's Wasm code is a separate ledger entry with its own TTL, and a vault that is not used for months can have both archived: **renewing the instance and the code is the owner's job** (an `extend` or a restore through the Stellar CLI or RPC), not the contract's.
6. Reentrancy: no external call before state change; the only external call is the token `transfer`, and it is the last thing a call does before its event.
7. There is no owner transfer (Q-06): the owner is chosen at `init` and never changes, so use a key or multisig the tenant will keep. `set_operator` and `set_treasury` are the only rotations.
8. `init` can be called by anyone, once. A vault that is deployed and initialized in two steps can be initialized by someone else in between, with roles that are not yours. Deploy and `init` in one step and read `owner()`, `operator()` and `treasury()` back before registering the vault (`scripts/deploy-vault.mjs`, C-05, does both and reads the roles and the code hash back from the chain before it reports success).

## Verification by MuxPay

When a tenant registers a vault, MuxPay reads the contract instance via `getLedgerEntries`, extracts the Wasm hash, and compares it with the allow-list `MUXPAY_VAULT_WASM_HASHES`. Unknown hash is rejected unless `ALLOW_UNVERIFIED_VAULTS=true` (dev only). The decision is `verifyVaultCode` in `@muxpay/stellar`: the hash must match an entry exactly (64 lowercase hex characters, no prefix or case folding), and the dev override lets unknown *code* through with a logged warning but never a missing contract or a non-Wasm one (a Stellar Asset Contract has no code to check). It is tested against the real instance entry of the vault deployed by `scripts/deploy-vault.mjs` (`packages/stellar/fixtures/vault-instance-testnet.json`). This stops registration of contracts that cannot be trusted to hold funds the tenant believes are recoverable.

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
