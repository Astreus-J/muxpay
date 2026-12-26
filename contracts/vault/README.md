# contracts/vault

Status: **Implemented** (C-03). Unit tests: `src/test.rs`. Invariants over random sequences of calls: `src/properties.rs` (C-08). Resource budget of the built Wasm: `src/budget.rs`.

Soroban `MuxPayVault` (Rust, `soroban-sdk` 30, target `wasm32v1-none`): a custody contract with a controlled exit for funds a SAC credits to a CAP-84 muxed address. It knows no customers and no balances, has no upgrade function and no owner transfer. See the [smart contract architecture](../../docs/architecture/smart-contract-architecture.md) and ADR-0006.

| Function | Who signs |
|---|---|
| `init(owner, operator, treasury)` | nobody, once |
| `withdraw(token, to, amount)` | owner |
| `sweep(token, amount)` (to the treasury) | operator |
| `set_operator(new)`, `set_treasury(new)` | owner |
| `owner()`, `operator()`, `treasury()`, `version()` | nobody |

```bash
cd contracts/vault
cargo fmt --check && cargo clippy --all-targets -- -D warnings && cargo test
../../scripts/vault-wasm-hash.sh   # builds the wasm and prints its SHA-256
cargo test budget -- --ignored --test-threads=1 --nocapture   # resources of every call, on the built wasm
VAULT_PROPERTY_SEQUENCES=5000 VAULT_PROPERTY_SECONDS=900 cargo test properties -- --nocapture   # a longer property run
VAULT_PROPERTY_SEED=1234 cargo test properties -- --nocapture   # replay one sequence and print it
../../scripts/vault-mutation-check.py   # removes each authorization and destination rule in turn: every test run must fail
../../scripts/vault-mutation-check.py --properties-only   # the same mutants against the property tests alone
```

Deploy it on testnet and verify it against the build with `node scripts/deploy-vault.mjs` (C-05; see the [deployment runbook](../../docs/operations/deployment.md)).

The Wasm hash depends on the toolchain that built it (the build embeds the Rust and SDK versions), so the hash that goes on the allow-list `MUXPAY_VAULT_WASM_HASHES` is the one of the CI build, not of a laptop.

Related issues: C-01..C-08.
