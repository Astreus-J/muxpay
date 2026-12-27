#![cfg(test)]

extern crate std;

use super::*;
use soroban_sdk::{
    symbol_short,
    testutils::{
        storage::Instance as _, Address as _, AuthorizedFunction, AuthorizedInvocation,
        Events as _, Ledger as _, MockAuth, MockAuthInvoke,
    },
    token::{StellarAssetClient, TokenClient},
    xdr::{ContractEventBody, Int128Parts, ScMap, ScMapEntry, ScSymbol, ScVal},
    Event as _, IntoVal, Symbol,
};

const FUNDS: i128 = 1_000;

struct Fixture {
    env: Env,
    vault: Address,
    c: MuxPayVaultClient<'static>,
    token: Address,
    owner: Address,
    operator: Address,
    treasury: Address,
}

impl Fixture {
    fn balance(&self, who: &Address) -> i128 {
        TokenClient::new(&self.env, &self.token).balance(who)
    }

    fn events(&self) -> soroban_sdk::testutils::ContractEvents {
        self.env.events().all().filter_by_contract(&self.vault)
    }
}

/// An uninitialized vault, with a real Stellar Asset Contract to move.
fn bare() -> Fixture {
    let env = Env::default();
    let vault = env.register(MuxPayVault, ());
    let c = MuxPayVaultClient::new(&env, &vault);
    let admin = Address::generate(&env);
    let token = env.register_stellar_asset_contract_v2(admin).address();
    Fixture {
        owner: Address::generate(&env),
        operator: Address::generate(&env),
        treasury: Address::generate(&env),
        env,
        vault,
        c,
        token,
    }
}

/// An initialized vault that holds `FUNDS` of the token. No authorization is mocked: each test says
/// who signs.
fn funded() -> Fixture {
    let f = bare();
    f.c.init(&f.owner, &f.operator, &f.treasury);
    f.env.mock_all_auths();
    StellarAssetClient::new(&f.env, &f.token).mint(&f.vault, &FUNDS);
    // Forget the mint's authorization so tests look only at their own.
    f.env.set_auths(&[]);
    f
}

/// From now on, `who` signs `fn_name(args)` on the vault, and nobody signs anything else.
fn allow(f: &Fixture, who: &Address, fn_name: &str, args: soroban_sdk::Vec<soroban_sdk::Val>) {
    f.env.mock_auths(&[MockAuth {
        address: who,
        invoke: &MockAuthInvoke {
            contract: &f.vault,
            fn_name,
            args,
            sub_invokes: &[],
        },
    }]);
}

#[test]
fn init_stores_roles_and_getters_return_them() {
    let f = bare();
    f.c.init(&f.owner, &f.operator, &f.treasury);
    assert_eq!(f.c.owner(), f.owner);
    assert_eq!(f.c.operator(), f.operator);
    assert_eq!(f.c.treasury(), f.treasury);
    assert_eq!(f.c.version(), 1);
}

#[test]
fn init_twice_fails_and_keeps_the_first_roles() {
    let f = bare();
    f.c.init(&f.owner, &f.operator, &f.treasury);
    let other = Address::generate(&f.env);
    assert_eq!(
        f.c.try_init(&other, &other, &other),
        Err(Ok(Error::AlreadyInitialized))
    );
    assert_eq!(f.c.owner(), f.owner);
    assert_eq!(f.c.operator(), f.operator);
    assert_eq!(f.c.treasury(), f.treasury);
}

#[test]
fn getters_fail_before_init() {
    let f = bare();
    assert_eq!(f.c.try_owner(), Err(Ok(Error::NotInitialized)));
    assert_eq!(f.c.try_operator(), Err(Ok(Error::NotInitialized)));
    assert_eq!(f.c.try_treasury(), Err(Ok(Error::NotInitialized)));
}

#[test]
fn every_function_that_acts_fails_before_init() {
    let f = bare();
    f.env.mock_all_auths();
    let any = Address::generate(&f.env);
    assert_eq!(
        f.c.try_withdraw(&f.token, &any, &1),
        Err(Ok(Error::NotInitialized))
    );
    assert_eq!(f.c.try_sweep(&f.token, &1), Err(Ok(Error::NotInitialized)));
    assert_eq!(f.c.try_set_operator(&any), Err(Ok(Error::NotInitialized)));
    assert_eq!(f.c.try_set_treasury(&any), Err(Ok(Error::NotInitialized)));
}

// ---- withdraw ----

#[test]
fn withdraw_sends_to_the_chosen_address_and_needs_the_owner_to_sign() {
    let f = funded();
    let to = Address::generate(&f.env);
    allow(
        &f,
        &f.owner,
        "withdraw",
        (&f.token, &to, 400_i128).into_val(&f.env),
    );
    f.c.withdraw(&f.token, &to, &400);
    assert_eq!(
        f.env.auths(),
        [(
            f.owner.clone(),
            AuthorizedInvocation {
                function: AuthorizedFunction::Contract((
                    f.vault.clone(),
                    Symbol::new(&f.env, "withdraw"),
                    (&f.token, &to, 400_i128).into_val(&f.env),
                )),
                sub_invocations: std::vec![],
            },
        )]
    );

    assert_eq!(f.balance(&to), 400);
    assert_eq!(f.balance(&f.vault), FUNDS - 400);
}

#[test]
fn withdraw_refuses_everyone_but_the_owner_and_moves_nothing() {
    let f = funded();
    let to = Address::generate(&f.env);
    let stranger = Address::generate(&f.env);
    let args = || (&f.token, &to, 400_i128).into_val(&f.env);

    // Nobody signs.
    assert!(f.c.try_withdraw(&f.token, &to, &400).is_err());
    // The operator, the treasury and a stranger sign: still refused.
    for who in [&f.operator, &f.treasury, &stranger, &to] {
        allow(&f, who, "withdraw", args());
        assert!(f.c.try_withdraw(&f.token, &to, &400).is_err());
    }
    assert_eq!(f.balance(&f.vault), FUNDS);
    assert_eq!(f.balance(&to), 0);

    // Control: the same call with the owner's signature goes through, so the refusals above were
    // about authorization and not about anything else in the call.
    allow(&f, &f.owner, "withdraw", args());
    f.c.withdraw(&f.token, &to, &400);
    assert_eq!(f.balance(&to), 400);
}

#[test]
fn withdraw_can_empty_the_vault() {
    let f = funded();
    let to = Address::generate(&f.env);
    f.env.mock_all_auths();
    f.c.withdraw(&f.token, &to, &FUNDS);
    assert_eq!(f.balance(&f.vault), 0);
    assert_eq!(f.balance(&to), FUNDS);
}

#[test]
fn withdraw_publishes_what_left_and_where_to() {
    let f = funded();
    let to = Address::generate(&f.env);
    f.env.mock_all_auths();
    f.c.withdraw(&f.token, &to, &250);
    assert_eq!(
        f.events(),
        std::vec![Withdrawn {
            token: f.token.clone(),
            to,
            amount: 250
        }
        .to_xdr(&f.env, &f.vault)]
    );
}

// ---- sweep ----

#[test]
fn sweep_sends_to_the_treasury_and_needs_the_operator_to_sign() {
    let f = funded();
    allow(
        &f,
        &f.operator,
        "sweep",
        (&f.token, 300_i128).into_val(&f.env),
    );
    f.c.sweep(&f.token, &300);
    assert_eq!(
        f.env.auths(),
        [(
            f.operator.clone(),
            AuthorizedInvocation {
                function: AuthorizedFunction::Contract((
                    f.vault.clone(),
                    symbol_short!("sweep"),
                    (&f.token, 300_i128).into_val(&f.env),
                )),
                sub_invocations: std::vec![],
            },
        )]
    );

    assert_eq!(f.balance(&f.treasury), 300);
    assert_eq!(f.balance(&f.vault), FUNDS - 300);
}

#[test]
fn sweep_refuses_everyone_but_the_operator_and_moves_nothing() {
    let f = funded();
    let stranger = Address::generate(&f.env);
    let args = || (&f.token, 300_i128).into_val(&f.env);

    assert!(f.c.try_sweep(&f.token, &300).is_err());
    // The owner cannot sweep either: sweeping is the operator's job, withdrawing is the owner's.
    for who in [&f.owner, &f.treasury, &stranger] {
        allow(&f, who, "sweep", args());
        assert!(f.c.try_sweep(&f.token, &300).is_err());
    }
    assert_eq!(f.balance(&f.vault), FUNDS);
    assert_eq!(f.balance(&f.treasury), 0);

    allow(&f, &f.operator, "sweep", args());
    f.c.sweep(&f.token, &300);
    assert_eq!(f.balance(&f.treasury), 300);
}

#[test]
fn sweep_has_no_destination_to_choose() {
    // The signature is `sweep(token, amount)`: a stolen operator key cannot name a destination, so the
    // only place it can send funds is the treasury, and the operator itself gets nothing.
    let f = funded();
    f.env.mock_all_auths();
    f.c.sweep(&f.token, &FUNDS);
    assert_eq!(f.balance(&f.treasury), FUNDS);
    assert_eq!(f.balance(&f.operator), 0);
    assert_eq!(f.balance(&f.owner), 0);
    assert_eq!(f.balance(&f.vault), 0);
}

#[test]
fn sweep_publishes_what_left() {
    let f = funded();
    f.env.mock_all_auths();
    f.c.sweep(&f.token, &125);
    assert_eq!(
        f.events(),
        std::vec![Swept {
            token: f.token.clone(),
            amount: 125
        }
        .to_xdr(&f.env, &f.vault)]
    );
}

// ---- amounts ----

#[test]
fn zero_and_negative_amounts_are_refused_by_both_exits() {
    let f = funded();
    let to = Address::generate(&f.env);
    f.env.mock_all_auths();
    for amount in [0_i128, -1, -FUNDS, i128::MIN] {
        assert_eq!(
            f.c.try_withdraw(&f.token, &to, &amount),
            Err(Ok(Error::InvalidAmount))
        );
        assert_eq!(
            f.c.try_sweep(&f.token, &amount),
            Err(Ok(Error::InvalidAmount))
        );
    }
    assert_eq!(f.balance(&f.vault), FUNDS);
    // The smallest valid amount works.
    f.c.sweep(&f.token, &1);
    assert_eq!(f.balance(&f.treasury), 1);
}

#[test]
fn more_than_the_vault_holds_fails_and_moves_nothing() {
    let f = funded();
    let to = Address::generate(&f.env);
    f.env.mock_all_auths();
    assert!(f.c.try_withdraw(&f.token, &to, &(FUNDS + 1)).is_err());
    assert!(f.c.try_sweep(&f.token, &(FUNDS + 1)).is_err());
    assert_eq!(f.balance(&f.vault), FUNDS);
    assert_eq!(f.balance(&to), 0);
    assert_eq!(f.balance(&f.treasury), 0);
}

// ---- role rotation ----

#[test]
fn set_operator_replaces_the_operator_and_needs_the_owner_to_sign() {
    let f = funded();
    let new = Address::generate(&f.env);
    allow(&f, &f.owner, "set_operator", (&new,).into_val(&f.env));
    f.c.set_operator(&new);
    assert_eq!(
        f.events(),
        std::vec![OperatorChanged {
            old: f.operator.clone(),
            new: new.clone()
        }
        .to_xdr(&f.env, &f.vault)]
    );
    assert_eq!(f.c.operator(), new);
    assert_eq!(f.c.owner(), f.owner);
    assert_eq!(f.c.treasury(), f.treasury);

    // The old operator can no longer sweep; the new one can.
    allow(
        &f,
        &f.operator,
        "sweep",
        (&f.token, 10_i128).into_val(&f.env),
    );
    assert!(f.c.try_sweep(&f.token, &10).is_err());
    allow(&f, &new, "sweep", (&f.token, 10_i128).into_val(&f.env));
    f.c.sweep(&f.token, &10);
    assert_eq!(f.balance(&f.treasury), 10);
}

#[test]
fn set_operator_refuses_everyone_but_the_owner() {
    let f = funded();
    let new = Address::generate(&f.env);
    assert!(f.c.try_set_operator(&new).is_err());
    // The operator cannot name its own successor, nor keep itself in place by force.
    for who in [&f.operator, &f.treasury, &new] {
        allow(&f, who, "set_operator", (&new,).into_val(&f.env));
        assert!(f.c.try_set_operator(&new).is_err());
    }
    assert_eq!(f.c.operator(), f.operator);
}

#[test]
fn set_treasury_redirects_sweep_and_needs_the_owner_to_sign() {
    let f = funded();
    let new = Address::generate(&f.env);
    allow(&f, &f.owner, "set_treasury", (&new,).into_val(&f.env));
    f.c.set_treasury(&new);
    assert_eq!(
        f.events(),
        std::vec![TreasuryChanged {
            old: f.treasury.clone(),
            new: new.clone()
        }
        .to_xdr(&f.env, &f.vault)]
    );
    assert_eq!(f.c.treasury(), new);
    assert_eq!(f.c.operator(), f.operator);

    f.env.mock_all_auths();
    f.c.sweep(&f.token, &70);
    assert_eq!(f.balance(&new), 70);
    assert_eq!(f.balance(&f.treasury), 0);
}

#[test]
fn set_treasury_refuses_everyone_but_the_owner() {
    let f = funded();
    let new = Address::generate(&f.env);
    assert!(f.c.try_set_treasury(&new).is_err());
    // The operator is the one a thief would hold: it must not be able to point sweep at itself.
    for who in [&f.operator, &f.treasury, &new] {
        allow(&f, who, "set_treasury", (&new,).into_val(&f.env));
        assert!(f.c.try_set_treasury(&new).is_err());
    }
    assert_eq!(f.c.treasury(), f.treasury);
}

#[test]
fn the_owner_cannot_be_changed() {
    // There is no function that changes it (Q-06). Everything that rotates a role leaves it alone.
    let f = funded();
    let new = Address::generate(&f.env);
    f.env.mock_all_auths();
    f.c.set_operator(&new);
    f.c.set_treasury(&new);
    f.c.sweep(&f.token, &1);
    assert_eq!(f.c.owner(), f.owner);
}

// ---- rent ----

fn instance_ttl(f: &Fixture) -> u32 {
    f.env
        .as_contract(&f.vault, || f.env.storage().instance().get_ttl())
}

fn pass_days(f: &Fixture, days: u32) {
    f.env
        .ledger()
        .with_mut(|l| l.sequence_number += days * DAY_IN_LEDGERS);
}

#[test]
fn init_sets_the_instance_to_live_for_90_days() {
    let f = bare();
    f.c.init(&f.owner, &f.operator, &f.treasury);
    assert_eq!(instance_ttl(&f), TTL_EXTEND_TO);
}

#[test]
fn every_call_that_changes_state_renews_the_instance() {
    let f = funded();
    f.env.mock_all_auths();
    let to = Address::generate(&f.env);
    let new = Address::generate(&f.env);

    // 61 days later fewer than 30 are left, so the next call renews to 90.
    for call in 0..4 {
        pass_days(&f, 61);
        assert!(
            instance_ttl(&f) < TTL_THRESHOLD,
            "setup: the instance should be due"
        );
        match call {
            0 => f.c.withdraw(&f.token, &to, &1),
            1 => f.c.sweep(&f.token, &1),
            2 => f.c.set_operator(&new),
            _ => f.c.set_treasury(&new),
        }
        assert_eq!(instance_ttl(&f), TTL_EXTEND_TO, "call {call} did not renew");
    }
}

#[test]
fn a_call_with_plenty_of_time_left_does_not_renew_it_again() {
    let f = funded();
    f.env.mock_all_auths();
    pass_days(&f, 10);
    let before = instance_ttl(&f);
    f.c.sweep(&f.token, &1);
    assert_eq!(instance_ttl(&f), before);
}

#[test]
fn getters_stay_read_only_and_do_not_renew() {
    let f = funded();
    pass_days(&f, 61);
    let before = instance_ttl(&f);
    f.c.owner();
    f.c.operator();
    f.c.treasury();
    f.c.version();
    assert_eq!(instance_ttl(&f), before);
}

// ---- what other software reads ----

fn sym(name: &str) -> ScVal {
    ScVal::Symbol(ScSymbol(name.try_into().unwrap()))
}

fn addr(a: &Address) -> ScVal {
    ScVal::from(a)
}

fn amount(v: i128) -> ScVal {
    ScVal::I128(Int128Parts {
        hi: (v >> 64) as i64,
        lo: v as u64,
    })
}

/// The map an event carries as its data, keys in the order the host sorts them.
fn map(mut entries: std::vec::Vec<(&str, ScVal)>) -> ScVal {
    entries.sort_by(|a, b| a.0.cmp(b.0));
    let entries: std::vec::Vec<ScMapEntry> = entries
        .into_iter()
        .map(|(k, v)| ScMapEntry {
            key: sym(k),
            val: v,
        })
        .collect();
    ScVal::Map(Some(ScMap(entries.try_into().unwrap())))
}

/// The topics and the data of the one event the vault published in the last call.
fn published(f: &Fixture) -> (std::vec::Vec<ScVal>, ScVal) {
    let events = f.events();
    assert_eq!(events.events().len(), 1);
    let ContractEventBody::V0(body) = &events.events()[0].body;
    (body.topics.to_vec(), body.data.clone())
}

#[test]
fn events_have_the_names_topics_and_fields_that_reconciliation_reads() {
    let f = funded();
    f.env.mock_all_auths();
    let to = Address::generate(&f.env);
    let new = Address::generate(&f.env);

    f.c.withdraw(&f.token, &to, &250);
    assert_eq!(
        published(&f),
        (
            std::vec![sym("withdrawn"), addr(&f.token)],
            map(std::vec![("to", addr(&to)), ("amount", amount(250))])
        )
    );

    f.c.sweep(&f.token, &125);
    assert_eq!(
        published(&f),
        (
            std::vec![sym("swept"), addr(&f.token)],
            map(std::vec![("amount", amount(125))])
        )
    );

    f.c.set_operator(&new);
    assert_eq!(
        published(&f),
        (
            std::vec![sym("operator_changed")],
            map(std::vec![("old", addr(&f.operator)), ("new", addr(&new))])
        )
    );

    f.c.set_treasury(&new);
    assert_eq!(
        published(&f),
        (
            std::vec![sym("treasury_changed")],
            map(std::vec![("old", addr(&f.treasury)), ("new", addr(&new))])
        )
    );
}

#[test]
fn the_rent_policy_is_30_days_to_renew_and_90_days_to_live() {
    // Written out in numbers so that changing the policy is a decision, not a side effect.
    assert_eq!(DAY_IN_LEDGERS, 17_280);
    assert_eq!(TTL_THRESHOLD, 518_400);
    assert_eq!(TTL_EXTEND_TO, 1_555_200);
}

#[test]
fn error_numbers_are_part_of_the_interface() {
    // Callers decode these numbers (the SDK, the deploy scripts), so they are part of the interface.
    assert_eq!(Error::AlreadyInitialized as u32, 1);
    assert_eq!(Error::NotInitialized as u32, 2);
    assert_eq!(Error::InvalidAmount as u32, 3);
}
