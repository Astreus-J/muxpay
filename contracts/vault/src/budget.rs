//! Resource budget of the built Wasm (C-04).
//!
//! The functional tests run the contract as native Rust, which is fast but leaves out everything the VM adds (loading and
//! running the Wasm), so their resource numbers say little. This test registers the **built `.wasm`**, calls every function
//! once and checks what the host metered. It is `#[ignore]`d because it needs the build output: run it after
//! `stellar contract build` (the `contracts` workflow does):
//!
//! ```text
//! cargo test --test-threads=1 budget -- --ignored --nocapture
//! ```
//!
//! `Env::default()` enforces the Mainnet per-transaction limits, so a call that no longer fits fails the test whatever the
//! ceilings below say. The ceilings are set about 25% above what was measured: they catch a change that makes a call much
//! heavier without turning every small edit into a failure. The measured numbers are in
//! `docs/architecture/smart-contract-architecture.md`.
#![cfg(test)]

extern crate std;

use super::*;
use soroban_sdk::{
    testutils::{cost_estimate::InvocationResources, Address as _, EnvTestConfig},
    token::StellarAssetClient,
};
use std::{fs, path::PathBuf, println, vec::Vec};

const DEFAULT_WASM: &str = "target/wasm32v1-none/release/muxpay_vault.wasm";

fn wasm() -> Vec<u8> {
    let path = std::env::var("MUXPAY_VAULT_WASM").map_or_else(
        |_| PathBuf::from(env!("CARGO_MANIFEST_DIR")).join(DEFAULT_WASM),
        PathBuf::from,
    );
    fs::read(&path).unwrap_or_else(|e| {
        panic!(
            "cannot read the built Wasm at {}: {e}. Run `stellar contract build` first, or set MUXPAY_VAULT_WASM.",
            path.display()
        )
    })
}

/// What one call may cost, as ceilings. Entry counts are exact: they follow from what the function reads and writes.
struct Ceiling {
    instructions: i64,
    mem_bytes: i64,
    disk_read_entries: u32,
    write_entries: u32,
}

fn report(name: &str, r: &InvocationResources) {
    println!(
        "budget {name}: instructions={} mem_bytes={} disk_read_entries={} memory_read_entries={} write_entries={} disk_read_bytes={} write_bytes={} events_bytes={}",
        r.instructions,
        r.mem_bytes,
        r.disk_read_entries,
        r.memory_read_entries,
        r.write_entries,
        r.disk_read_bytes,
        r.write_bytes,
        r.contract_events_size_bytes
    );
}

fn check(name: &str, r: &InvocationResources, c: &Ceiling) {
    report(name, r);
    assert!(
        r.instructions <= c.instructions,
        "{name}: {} instructions, ceiling {}",
        r.instructions,
        c.instructions
    );
    assert!(
        r.mem_bytes <= c.mem_bytes,
        "{name}: {} memory bytes, ceiling {}",
        r.mem_bytes,
        c.mem_bytes
    );
    assert_eq!(
        r.disk_read_entries, c.disk_read_entries,
        "{name}: disk reads"
    );
    assert_eq!(r.write_entries, c.write_entries, "{name}: writes");
}

#[test]
#[ignore = "needs the built Wasm: run `stellar contract build`, then `cargo test budget -- --ignored`"]
fn every_call_fits_the_mainnet_limits_and_the_measured_ceilings() {
    // No snapshot file: it would hold the whole Wasm and change on every build.
    let env = Env::new_with_config(EnvTestConfig {
        capture_snapshot_at_drop: false,
    });
    let bytes = wasm();
    let vault = env.register(bytes.as_slice(), ());
    let c = MuxPayVaultClient::new(&env, &vault);
    let owner = Address::generate(&env);
    let operator = Address::generate(&env);
    let treasury = Address::generate(&env);
    let token = env
        .register_stellar_asset_contract_v2(Address::generate(&env))
        .address();
    env.mock_all_auths();

    // Each ceiling is about 25% above the number measured on the Wasm built on 2026-12-24 (5177 bytes).
    assert!(
        bytes.len() <= 6_500,
        "the Wasm grew to {} bytes",
        bytes.len()
    );

    c.init(&owner, &operator, &treasury);
    check(
        "init",
        &env.cost_estimate().resources(),
        &Ceiling {
            instructions: 460_000,
            mem_bytes: 1_520_000,
            disk_read_entries: 0,
            write_entries: 1,
        },
    );

    StellarAssetClient::new(&env, &token).mint(&vault, &10_000);

    c.sweep(&token, &100);
    check(
        "sweep",
        &env.cost_estimate().resources(),
        &Ceiling {
            instructions: 675_000,
            mem_bytes: 1_550_000,
            disk_read_entries: 1,
            write_entries: 3,
        },
    );

    c.withdraw(&token, &Address::generate(&env), &100);
    check(
        "withdraw",
        &env.cost_estimate().resources(),
        &Ceiling {
            instructions: 675_000,
            mem_bytes: 1_550_000,
            disk_read_entries: 1,
            write_entries: 3,
        },
    );

    c.set_operator(&Address::generate(&env));
    check(
        "set_operator",
        &env.cost_estimate().resources(),
        &Ceiling {
            instructions: 510_000,
            mem_bytes: 1_530_000,
            disk_read_entries: 0,
            write_entries: 2,
        },
    );

    c.set_treasury(&Address::generate(&env));
    check(
        "set_treasury",
        &env.cost_estimate().resources(),
        &Ceiling {
            instructions: 510_000,
            mem_bytes: 1_530_000,
            disk_read_entries: 0,
            write_entries: 2,
        },
    );

    // A getter is read-only: it writes nothing and renews nothing.
    c.owner();
    check(
        "owner",
        &env.cost_estimate().resources(),
        &Ceiling {
            instructions: 420_000,
            mem_bytes: 1_520_000,
            disk_read_entries: 0,
            write_entries: 0,
        },
    );
}
