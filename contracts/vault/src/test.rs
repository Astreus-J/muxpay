#![cfg(test)]

use super::*;
use soroban_sdk::testutils::Address as _;

fn setup() -> (Env, MuxPayVaultClient<'static>, Address, Address, Address) {
    let env = Env::default();
    let id = env.register(MuxPayVault, ());
    let client = MuxPayVaultClient::new(&env, &id);
    let (owner, operator, treasury) = (
        Address::generate(&env),
        Address::generate(&env),
        Address::generate(&env),
    );
    (env, client, owner, operator, treasury)
}

#[test]
fn init_stores_roles_and_getters_return_them() {
    let (_env, c, owner, operator, treasury) = setup();
    c.init(&owner, &operator, &treasury);
    assert_eq!(c.owner(), owner);
    assert_eq!(c.operator(), operator);
    assert_eq!(c.treasury(), treasury);
    assert_eq!(c.version(), 1);
}

#[test]
fn init_twice_fails_and_keeps_the_first_roles() {
    let (env, c, owner, operator, treasury) = setup();
    c.init(&owner, &operator, &treasury);
    let other = Address::generate(&env);
    assert_eq!(
        c.try_init(&other, &other, &other),
        Err(Ok(Error::AlreadyInitialized))
    );
    assert_eq!(c.owner(), owner);
}

#[test]
fn getters_fail_before_init() {
    let (_env, c, _o, _p, _t) = setup();
    assert_eq!(c.try_owner(), Err(Ok(Error::NotInitialized)));
    assert_eq!(c.try_operator(), Err(Ok(Error::NotInitialized)));
    assert_eq!(c.try_treasury(), Err(Ok(Error::NotInitialized)));
}
