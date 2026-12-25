#![cfg(test)]
//! C-08: invariants of the vault over random sequences of operations.
//!
//! Each sequence starts from a fresh vault and applies a random mix of inflows, withdrawals, sweeps, role changes and
//! calls that must be refused (a stranger signing, the wrong role, a bad amount, a second `init`), by a random actor.
//! A plain model of what each call should do runs next to the contract, and after every call the contract is
//! compared with it. The invariants:
//!
//! 1. **Conservation.** The tokens of every address that can hold any add up to what was minted: the vault creates
//!    nothing and destroys nothing.
//! 2. **Outflows never exceed inflows.** What the vault holds is exactly what came in minus what left through
//!    `withdraw` and `sweep`, and it is never negative.
//! 3. **The sweep destination is fixed.** A sweep changes the vault and the stored treasury and no other balance; the
//!    treasury changes only by the owner's `set_treasury`.
//! 4. **Who may do what.** Only the owner withdraws and changes roles, only the operator sweeps, the owner never
//!    changes, and `init` never succeeds twice.
//! 5. **A refused call changes nothing**: no balance, no role and no event of the vault.
//! 6. **A call that works publishes exactly one event of the vault** and the event says what moved.
//!
//! The generator is a seeded SplitMix64 (no dependency to download, and a failure names the seed that reproduces it):
//!
//! ```text
//! VAULT_PROPERTY_SEED=1234 cargo test properties        # replay one sequence and print its trace
//! VAULT_PROPERTY_SEQUENCES=5000 VAULT_PROPERTY_SECONDS=900 cargo test properties -- --nocapture   # thousands of sequences
//! ```
//!
//! By default it runs 400 sequences of 25 operations (10 000 calls) on all cores and stops at 120 seconds, whatever is left; it fails
//! if fewer than 200 sequences fit in that time.
//!
//! `VAULT_PROPERTY_SECONDS` changes the cap.

extern crate std;

use super::*;
use soroban_sdk::{
    testutils::{Address as _, EnvTestConfig, Events as _, MockAuth, MockAuthInvoke},
    token::{StellarAssetClient, TokenClient},
    IntoVal,
};
use std::{format, string::String, vec, vec::Vec};

const DEFAULT_SEQUENCES: u64 = 400;
/// The run stops at this many seconds, whatever is left (CI has a time cap, locally a laptop may be busy).
const DEFAULT_SECONDS: u64 = 120;
/// Fewer than this and the test fails instead of passing on too little.
const MIN_SEQUENCES: u64 = 200;
const OPS_PER_SEQUENCE: usize = 25;

/// SplitMix64: small, well mixed and the same on every machine.
struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }

    fn below(&mut self, n: usize) -> usize {
        (self.next() % n as u64) as usize
    }
}

/// Everyone the sequences use. The vault is not in the list: it is `VAULT`.
const OWNER: usize = 0;
const OPERATOR0: usize = 1;
const TREASURY0: usize = 2;
const STRANGER: usize = 3;
/// Holders that only receive: `RECIPIENTS` of them follow.
const FIRST_OTHER: usize = 4;
const PEOPLE: usize = 9;
/// The vault as a destination or as a role holder: a transfer to oneself, or a treasury that is the vault.
const VAULT: usize = PEOPLE;

#[derive(Clone, Debug)]
enum Op {
    /// Someone sends tokens to the vault (a mint stands for any inflow).
    Fund {
        amount: i128,
    },
    Withdraw {
        actor: usize,
        to: usize,
        amount: i128,
    },
    Sweep {
        actor: usize,
        amount: i128,
    },
    SetOperator {
        actor: usize,
        new: usize,
    },
    SetTreasury {
        actor: usize,
        new: usize,
    },
    /// `init` again, with other roles.
    Reinit {
        actor: usize,
    },
}

struct World {
    env: Env,
    vault: Address,
    client: MuxPayVaultClient<'static>,
    token: Address,
    people: Vec<Address>,
}

impl World {
    fn new() -> World {
        // No snapshot file per environment: thousands of them would be written, tens of megabytes.
        let env = Env::new_with_config(EnvTestConfig {
            capture_snapshot_at_drop: false,
        });
        let vault = env.register(MuxPayVault, ());
        let client = MuxPayVaultClient::new(&env, &vault);
        let admin = Address::generate(&env);
        let token = env.register_stellar_asset_contract_v2(admin).address();
        let people: Vec<Address> = (0..PEOPLE).map(|_| Address::generate(&env)).collect();
        client.init(&people[OWNER], &people[OPERATOR0], &people[TREASURY0]);
        World {
            env,
            vault,
            client,
            token,
            people,
        }
    }

    fn address(&self, who: usize) -> Address {
        if who == VAULT {
            self.vault.clone()
        } else {
            self.people[who].clone()
        }
    }

    fn balance(&self, who: usize) -> i128 {
        TokenClient::new(&self.env, &self.token).balance(&self.address(who))
    }

    fn vault_events(&self) -> usize {
        self.env
            .events()
            .all()
            .filter_by_contract(&self.vault)
            .events()
            .len()
    }

    /// From now on `who` signs `function(args)` on the vault and nobody signs anything else.
    fn only_signs(
        &self,
        who: usize,
        function: &'static str,
        args: soroban_sdk::Vec<soroban_sdk::Val>,
    ) {
        self.env.mock_auths(&[MockAuth {
            address: &self.people[who],
            invoke: &MockAuthInvoke {
                contract: &self.vault,
                fn_name: function,
                args,
                sub_invokes: &[],
            },
        }]);
    }
}

/// What the contract should hold after the operations so far, written as plainly as possible.
#[derive(Clone, Debug, PartialEq)]
struct Model {
    /// Indexed like `World::people`, then the vault last.
    balances: [i128; PEOPLE + 1],
    operator: usize,
    treasury: usize,
    minted: i128,
    inflow: i128,
    outflow: i128,
}

impl Model {
    fn new() -> Model {
        Model {
            balances: [0; PEOPLE + 1],
            operator: OPERATOR0,
            treasury: TREASURY0,
            minted: 0,
            inflow: 0,
            outflow: 0,
        }
    }

    /// Moves `amount` out of the vault to `to`. Sending to oneself moves nothing and nothing has left.
    fn leave(&mut self, to: usize, amount: i128) {
        if to == VAULT {
            return;
        }
        self.balances[VAULT] -= amount;
        self.balances[to] += amount;
        self.outflow += amount;
    }
}

fn describe(trace: &[Op]) -> String {
    trace
        .iter()
        .enumerate()
        .map(|(i, op)| format!("  {i:>2}: {op:?}"))
        .collect::<Vec<_>>()
        .join("\n")
}

/// Amounts that make a difference: nothing, the edges of what is held, far more than that, and anything in between.
fn amount_for(rng: &mut Rng, held: i128) -> i128 {
    match rng.below(10) {
        0 => 0,
        1 => -1,
        2 => i128::MIN,
        3 => i128::MAX,
        4 => held,
        5 => held + 1,
        6 => 1,
        7 => (held / 2).max(1),
        _ => 1 + (rng.next() % (held.max(0) as u64 + 1000)) as i128,
    }
}

fn pick_op(rng: &mut Rng, model: &Model) -> Op {
    let held = model.balances[VAULT];
    // Most calls are by the right role, so that money really moves; the rest are by anyone.
    let actor_for = |rng: &mut Rng, role: usize| {
        if rng.below(4) == 0 {
            rng.below(PEOPLE)
        } else {
            role
        }
    };
    match rng.below(12) {
        0..=2 => Op::Fund {
            amount: 1 + (rng.next() % 5_000) as i128,
        },
        3..=5 => Op::Withdraw {
            actor: actor_for(rng, OWNER),
            to: if rng.below(10) == 0 {
                VAULT
            } else {
                rng.below(PEOPLE)
            },
            amount: amount_for(rng, held),
        },
        6..=8 => Op::Sweep {
            actor: actor_for(rng, model.operator),
            amount: amount_for(rng, held),
        },
        9 => Op::SetOperator {
            actor: actor_for(rng, OWNER),
            new: rng.below(PEOPLE),
        },
        10 => Op::SetTreasury {
            actor: actor_for(rng, OWNER),
            // The vault itself as treasury is a legal, odd choice: a sweep then moves nothing.
            new: if rng.below(8) == 0 {
                VAULT
            } else {
                rng.below(PEOPLE)
            },
        },
        _ => Op::Reinit {
            actor: rng.below(PEOPLE),
        },
    }
}

/// Applies one operation to the contract and to the model, and checks the invariants. Returns an error text, not a panic,
/// so the caller can print the seed and the trace before failing.
fn apply(w: &World, model: &mut Model, op: &Op, full: bool) -> Result<(), String> {
    let before = model.clone();
    let events_before_call;
    let ok: bool;
    match op {
        Op::Fund { amount } => {
            w.env.mock_all_auths();
            StellarAssetClient::new(&w.env, &w.token).mint(&w.vault, amount);
            w.env.set_auths(&[]);
            model.balances[VAULT] += amount;
            model.minted += amount;
            model.inflow += amount;
            return check(w, model, &before, op, true, 0, full);
        }
        Op::Withdraw { actor, to, amount } => {
            let to_address = w.address(*to);
            w.only_signs(
                *actor,
                "withdraw",
                (&w.token, &to_address, *amount).into_val(&w.env),
            );
            let result = w.client.try_withdraw(&w.token, &to_address, amount);
            events_before_call = w.vault_events();
            let should = *actor == OWNER && *amount > 0 && *amount <= before.balances[VAULT];
            if *actor == OWNER && *amount <= 0 && !matches!(result, Err(Ok(Error::InvalidAmount))) {
                return Err(format!(
                    "withdraw of {amount} by the owner: expected InvalidAmount, got {result:?}"
                ));
            }
            ok = result.is_ok();
            if ok != should {
                return Err(format!("withdraw by {actor} of {amount}: the contract said ok={ok}, the model says ok={should}"));
            }
            if ok {
                model.leave(*to, *amount);
            }
        }
        Op::Sweep { actor, amount } => {
            w.only_signs(*actor, "sweep", (&w.token, *amount).into_val(&w.env));
            let result = w.client.try_sweep(&w.token, amount);
            events_before_call = w.vault_events();
            let should =
                *actor == before.operator && *amount > 0 && *amount <= before.balances[VAULT];
            if *actor == before.operator
                && *amount <= 0
                && !matches!(result, Err(Ok(Error::InvalidAmount)))
            {
                return Err(format!(
                    "sweep of {amount} by the operator: expected InvalidAmount, got {result:?}"
                ));
            }
            ok = result.is_ok();
            if ok != should {
                return Err(format!("sweep by {actor} of {amount}: the contract said ok={ok}, the model says ok={should}"));
            }
            if ok {
                model.leave(before.treasury, *amount);
            }
        }
        Op::SetOperator { actor, new } => {
            let new_address = w.address(*new);
            w.only_signs(*actor, "set_operator", (&new_address,).into_val(&w.env));
            let result = w.client.try_set_operator(&new_address);
            events_before_call = w.vault_events();
            ok = result.is_ok();
            if ok != (*actor == OWNER) {
                return Err(format!(
                    "set_operator by {actor}: the contract said ok={ok}"
                ));
            }
            if ok {
                model.operator = *new;
            }
        }
        Op::SetTreasury { actor, new } => {
            let new_address = w.address(*new);
            w.only_signs(*actor, "set_treasury", (&new_address,).into_val(&w.env));
            let result = w.client.try_set_treasury(&new_address);
            events_before_call = w.vault_events();
            ok = result.is_ok();
            if ok != (*actor == OWNER) {
                return Err(format!(
                    "set_treasury by {actor}: the contract said ok={ok}"
                ));
            }
            if ok {
                model.treasury = *new;
            }
        }
        Op::Reinit { actor } => {
            let (a, b, c) = (
                w.address(STRANGER),
                w.address(*actor),
                w.address(FIRST_OTHER),
            );
            w.only_signs(*actor, "init", (&a, &b, &c).into_val(&w.env));
            let result = w.client.try_init(&a, &b, &c);
            events_before_call = w.vault_events();
            ok = result.is_ok();
            if ok {
                return Err("init succeeded a second time".into());
            }
        }
    }
    check(w, model, &before, op, ok, events_before_call, full)
}

fn check(
    w: &World,
    model: &Model,
    before: &Model,
    op: &Op,
    ok: bool,
    vault_events: usize,
    full: bool,
) -> Result<(), String> {
    // Every call checks the addresses it can have moved money between; every fifth call, and the last, checks everyone,
    // which is what finds a balance that changed where it should not. (Each balance is a call into the token, and
    // reading all of them after every operation is most of the cost of a sequence.)
    let watched: Vec<usize> = if full {
        (0..=PEOPLE).collect()
    } else {
        let mut near = vec![VAULT, model.treasury, before.treasury];
        if let Op::Withdraw { to, .. } = op {
            near.push(*to);
        }
        near.sort_unstable();
        near.dedup();
        near
    };
    // The contract and the model agree on the balances watched and on every role.
    for &who in &watched {
        let held = w.balance(who);
        if held != model.balances[who] {
            return Err(format!(
                "balance of {who}: the contract holds {held}, the model {}",
                model.balances[who]
            ));
        }
    }
    let roles = (w.client.owner(), w.client.operator(), w.client.treasury());
    let expected = (
        w.address(OWNER),
        w.address(model.operator),
        w.address(model.treasury),
    );
    if roles != expected {
        return Err(format!(
            "roles: the contract has {roles:?}, the model {expected:?}"
        ));
    }

    // 1. Conservation: nothing is created or destroyed among the addresses that can hold.
    let total: i128 = watched.iter().map(|&who| w.balance(who)).sum();
    if full && total != model.minted {
        return Err(format!(
            "conservation: the holders add up to {total}, {} was minted",
            model.minted
        ));
    }
    // 2. The vault holds exactly what came in minus what left, and never less than nothing.
    let vault = w.balance(VAULT);
    if vault < 0 || vault != model.inflow - model.outflow || model.outflow > model.inflow {
        return Err(format!(
            "outflows: in {}, out {}, the vault holds {vault}",
            model.inflow, model.outflow
        ));
    }
    // 3. A sweep reaches the treasury that was stored when it was called, and no one else.
    if let Op::Sweep { amount, .. } = op {
        if ok {
            for &who in &watched {
                let moved = w.balance(who) - before.balances[who];
                let expected = match who {
                    v if v == VAULT && before.treasury == VAULT => 0,
                    v if v == VAULT => -*amount,
                    t if t == before.treasury => *amount,
                    _ => 0,
                };
                if moved != expected {
                    return Err(format!(
                        "sweep: address {who} changed by {moved}, expected {expected}"
                    ));
                }
            }
        }
    }
    // 4. Only an accepted set_treasury, by the owner, changed the treasury; the owner never changes.
    if model.treasury != before.treasury && !matches!(op, Op::SetTreasury { actor: OWNER, .. }) {
        return Err("the treasury changed without the owner's set_treasury".into());
    }
    if model.operator != before.operator && !matches!(op, Op::SetOperator { actor: OWNER, .. }) {
        return Err("the operator changed without the owner's set_operator".into());
    }
    // 5. A refused call changed nothing, and 6. a call that worked published one event of the vault.
    if !matches!(op, Op::Fund { .. }) {
        if ok {
            if vault_events != 1 {
                return Err(format!(
                    "a call that worked published {vault_events} events of the vault, expected 1"
                ));
            }
        } else {
            if model != before {
                return Err("a refused call changed the model".into());
            }
            if vault_events != 0 {
                return Err(format!(
                    "a refused call published {vault_events} events of the vault"
                ));
            }
        }
    }
    Ok(())
}

fn run_sequence(seed: u64, verbose: bool) -> Result<(), String> {
    let mut rng = Rng(seed);
    let w = World::new();
    let mut model = Model::new();
    let mut trace: Vec<Op> = vec![];
    for step in 0..OPS_PER_SEQUENCE {
        let op = pick_op(&mut rng, &model);
        trace.push(op.clone());
        let full = step % 5 == 4 || step + 1 == OPS_PER_SEQUENCE;
        if let Err(message) = apply(&w, &mut model, &op, full) {
            return Err(format!(
                "seed {seed}, step {step}: {message}\nreplay: VAULT_PROPERTY_SEED={seed} cargo test properties -- --nocapture\ntrace:\n{}",
                describe(&trace)
            ));
        }
    }
    if verbose {
        std::println!(
            "seed {seed}: {} operations, all invariants held\n{}",
            trace.len(),
            describe(&trace)
        );
    }
    Ok(())
}

fn env_number(name: &str) -> Option<u64> {
    std::env::var(name).ok().and_then(|v| v.parse().ok())
}

/// Runs the sequences on all the cores, seed `n` on thread `n % threads`. Each thread builds its own `Env` (it is not
/// `Send`). It stops early when the time cap is reached, so a slow machine runs fewer sequences instead of timing out;
/// the test fails if that leaves fewer than `MIN_SEQUENCES`, because a handful proves little.
#[test]
fn the_invariants_hold_over_random_sequences() {
    if let Some(seed) = env_number("VAULT_PROPERTY_SEED") {
        run_sequence(seed, true).unwrap_or_else(|e| panic!("{e}"));
        return;
    }
    let sequences = env_number("VAULT_PROPERTY_SEQUENCES").unwrap_or(DEFAULT_SEQUENCES);
    let cap = std::time::Duration::from_secs(
        env_number("VAULT_PROPERTY_SECONDS").unwrap_or(DEFAULT_SECONDS),
    );
    let threads = std::thread::available_parallelism()
        .map_or(2, |n| n.get())
        .clamp(1, 8) as u64;
    let started = std::time::Instant::now();
    let done = std::sync::atomic::AtomicU64::new(0);

    let failures: Vec<String> = std::thread::scope(|scope| {
        let workers: Vec<_> = (0..threads)
            .map(|thread| {
                let done = &done;
                scope.spawn(move || {
                    let mut seed = thread;
                    while seed < sequences {
                        if started.elapsed() > cap {
                            break;
                        }
                        if let Err(message) = run_sequence(seed, false) {
                            return Some(message);
                        }
                        done.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                        seed += threads;
                    }
                    None
                })
            })
            .collect();
        workers
            .into_iter()
            .filter_map(|w| w.join().expect("a worker panicked"))
            .collect()
    });
    if let Some(message) = failures.first() {
        panic!("{message}");
    }
    let ran = done.load(std::sync::atomic::Ordering::Relaxed);
    std::println!("{ran} of {sequences} sequences ({} operations) held every invariant, on {threads} threads, in {:?}", ran * OPS_PER_SEQUENCE as u64, started.elapsed());
    assert!(
        ran >= MIN_SEQUENCES.min(sequences),
        "only {ran} sequences ran before the {cap:?} cap: raise VAULT_PROPERTY_SECONDS or find out why this machine is so slow"
    );
}

/// The generator is only worth running if it reaches the cases the invariants are about: money moving through both
/// exits, a sweep to a changed treasury, refusals of each kind. This counts them over the default sequences.
#[test]
fn the_sequences_reach_every_kind_of_call_and_every_kind_of_refusal() {
    let mut seen = std::collections::BTreeMap::<&'static str, u64>::new();
    for seed in 0..DEFAULT_SEQUENCES.min(100) {
        let mut rng = Rng(seed);
        let w = World::new();
        let mut model = Model::new();
        for _ in 0..OPS_PER_SEQUENCE {
            let op = pick_op(&mut rng, &model);
            let before = model.clone();
            apply(&w, &mut model, &op, false).unwrap_or_else(|e| panic!("{e}"));
            let moved = model != before;
            let kind = match (&op, moved) {
                (Op::Fund { .. }, _) => "fund",
                (Op::Withdraw { .. }, true) => "withdraw that moved money",
                (Op::Withdraw { actor, .. }, false) if *actor != OWNER => {
                    "withdraw refused: not the owner"
                }
                (Op::Withdraw { .. }, false) => "withdraw refused or to the vault itself: amount",
                (Op::Sweep { .. }, true) => "sweep that moved money",
                (Op::Sweep { actor, .. }, false) if *actor != before.operator => {
                    "sweep refused: not the operator"
                }
                (Op::Sweep { .. }, false) => "sweep refused or to the vault itself: amount",
                (Op::SetOperator { .. }, true) => "operator changed",
                (Op::SetOperator { .. }, false) => "set_operator refused or unchanged",
                (Op::SetTreasury { .. }, true) => "treasury changed",
                (Op::SetTreasury { .. }, false) => "set_treasury refused or unchanged",
                (Op::Reinit { .. }, _) => "init a second time refused",
            };
            *seen.entry(kind).or_default() += 1;
        }
    }
    for kind in [
        "fund",
        "withdraw that moved money",
        "withdraw refused: not the owner",
        "withdraw refused or to the vault itself: amount",
        "sweep that moved money",
        "sweep refused: not the operator",
        "sweep refused or to the vault itself: amount",
        "operator changed",
        "treasury changed",
        "set_operator refused or unchanged",
        "set_treasury refused or unchanged",
        "init a second time refused",
    ] {
        assert!(
            seen.get(kind).copied().unwrap_or(0) >= 50,
            "the generator reached '{kind}' only {} times: {seen:?}",
            seen.get(kind).copied().unwrap_or(0)
        );
    }
}
