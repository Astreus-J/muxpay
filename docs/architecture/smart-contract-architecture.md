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

Unit tests with `soroban-sdk` testutils (C-03, C-04): auth required for each privileged call; `init` twice fails; sweep goes only to treasury; amount ≤ 0 rejected; operator rotation. Property tests (C-08, `contracts/vault/src/properties.rs`): random sequences of inflows, withdrawals, sweeps, role changes and refused calls, by a random actor, run next to a plain model of what each call should do; after each call the contract is compared with the model, and the invariants are conservation (nothing is created or destroyed), outflows never exceed inflows, the sweep destination is the stored treasury and changes only by the owner, only the right role may act, a refused call changes nothing and a call that works publishes one event. The generator is a seeded SplitMix64, so a failure prints the seed that replays it. Testnet deploy script verifies Wasm hash equals build output.

## Resource budget

Measured by `contracts/vault/src/budget.rs` on the **built Wasm** (5177 bytes), run by the `contracts` workflow after the build and printed in its step summary. `Env::default()` enforces the Mainnet per-transaction limits as the SDK snapshot has them (400,000,000 instructions, 41,943,040 memory bytes, 200 read and 200 write entries, 200,000 read bytes, 132,096 write bytes, 16,384 event bytes), so a call that stopped fitting would fail the test whatever the ceilings say.

| Call | Instructions | Memory bytes | Disk reads | Writes | Write bytes | Event bytes |
|---|---:|---:|---:|---:|---:|---:|
| `init` | 365,971 | 1,213,480 | 0 | 1 | 312 | 0 |
| `sweep` | 539,432 | 1,239,740 | 1 | 3 | 520 | 392 |
| `withdraw` | 537,688 | 1,241,528 | 1 | 3 | 520 | 448 |
| `set_operator` | 406,217 | 1,221,319 | 0 | 2 | 384 | 192 |
| `set_treasury` | 406,596 | 1,221,591 | 0 | 2 | 384 | 192 |
| `owner()` (a getter) | 333,161 | 1,211,867 | 0 | 0 | 0 | 0 |

`sweep` uses about 0.13% of the instruction limit and about 3% of the memory limit. Even a getter costs 333,161 instructions, so most of a call is a fixed cost (starting the VM and reading the instance) and the vault's own logic adds little on top. `sweep` and `withdraw` touch one entry on disk and write three; the test records these counts but does not break them down by entry.

What these numbers are not: the host's metering of one call in a test, with the token being the Stellar Asset Contract the SDK registers (the same built-in code as on the network) and authorization mocked. They leave out the transaction's own size, the signature checks of real accounts, and the rent the network charges to keep the Wasm and instance entries alive. Compare them with a simulation on the network before relying on a fee. The ceilings in the test sit about 25% above these numbers: a change that makes a call much heavier fails CI, and a change that moves a number a little means updating this table with it.

## Known unknowns

Behavior with `AUTH_REQUIRED` assets (known since E-02: the vault is refused with `#11` until the issuer authorizes it, see the validation record, section 11); TTL strategy (Q-06); `sweep` and `withdraw` fit the limits by a wide margin (see [Resource budget](#resource-budget)); what is still unknown is the fee on the live network, which depends on its settings at the time.
