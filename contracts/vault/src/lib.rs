#![no_std]
//! MuxPayVault: a minimal custody contract with a controlled exit (ADR-0006).
//!
//! A SAC credits the underlying `C…` address of a CAP-84 muxed destination and runs no code in it, so
//! funds sent to a vault with no way out would be stuck. This contract is that way out and nothing more:
//! it knows no customers, no ids and no per-customer balances. Attribution happens off-chain.
//!
//! Roles:
//! - `owner` moves funds anywhere (`withdraw`) and rotates the other two roles. It cannot be changed:
//!   there is no owner transfer in the MVP (Q-06), so choose it with care.
//! - `operator` moves funds only to the stored `treasury` (`sweep`).
//! - `treasury` is where `sweep` sends funds. Only the owner changes it.
//!
//! There is no upgrade function, so the Wasm hash identifies the exact behaviour of a vault.
//! The design is in docs/architecture/smart-contract-architecture.md.

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, token::TokenClient,
    Address, Env,
};

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    AlreadyInitialized = 1,
    NotInitialized = 2,
    /// `withdraw` and `sweep` refuse an amount that is zero or negative.
    InvalidAmount = 3,
}

/// Storage keys are plain enum variants. Addresses are values, never keys (CAP-84 forbids muxed keys).
#[contracttype]
#[derive(Clone)]
enum DataKey {
    Owner,
    Operator,
    Treasury,
}

/// Bump when the storage layout or the authorization model changes.
const VERSION: u32 = 1;

/// A ledger closes about every 5 seconds, so a day is about 17 280 ledgers.
const DAY_IN_LEDGERS: u32 = 17_280;
/// Every call that changes state renews the instance when fewer than 30 days are left...
const TTL_THRESHOLD: u32 = 30 * DAY_IN_LEDGERS;
/// ...and renews it to 90 days (the network's maximum entry TTL is about 365 days).
const TTL_EXTEND_TO: u32 = 90 * DAY_IN_LEDGERS;

/// `token` left the vault for any address, by the owner.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Withdrawn {
    #[topic]
    pub token: Address,
    pub to: Address,
    pub amount: i128,
}

/// `token` left the vault for the treasury, by the operator.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Swept {
    #[topic]
    pub token: Address,
    pub amount: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct OperatorChanged {
    pub old: Address,
    pub new: Address,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct TreasuryChanged {
    pub old: Address,
    pub new: Address,
}

#[contract]
pub struct MuxPayVault;

#[contractimpl]
impl MuxPayVault {
    /// Stores the three roles. Callable once, by anyone: whoever deploys the vault must call it in the
    /// same step and then read the roles back, because the first caller wins.
    pub fn init(
        env: Env,
        owner: Address,
        operator: Address,
        treasury: Address,
    ) -> Result<(), Error> {
        let s = env.storage().instance();
        if s.has(&DataKey::Owner) {
            return Err(Error::AlreadyInitialized);
        }
        s.set(&DataKey::Owner, &owner);
        s.set(&DataKey::Operator, &operator);
        s.set(&DataKey::Treasury, &treasury);
        Self::renew(&env);
        Ok(())
    }

    /// Sends `amount` of `token` from the vault to `to`. Only the owner.
    ///
    /// `to` is an `Address`, not a `MuxedAddress`: an outflow goes to an account or a contract.
    pub fn withdraw(env: Env, token: Address, to: Address, amount: i128) -> Result<(), Error> {
        Self::owner(env.clone())?.require_auth();
        Self::check_amount(amount)?;
        Self::renew(&env);
        Self::send(&env, &token, &to, amount);
        Withdrawn { token, to, amount }.publish(&env);
        Ok(())
    }

    /// Sends `amount` of `token` from the vault to the stored treasury. Only the operator.
    /// The destination is not a parameter: a stolen operator key can move funds only to the treasury.
    pub fn sweep(env: Env, token: Address, amount: i128) -> Result<(), Error> {
        Self::operator(env.clone())?.require_auth();
        Self::check_amount(amount)?;
        let treasury = Self::treasury(env.clone())?;
        Self::renew(&env);
        Self::send(&env, &token, &treasury, amount);
        Swept { token, amount }.publish(&env);
        Ok(())
    }

    /// Replaces the operator. Only the owner.
    pub fn set_operator(env: Env, new: Address) -> Result<(), Error> {
        Self::owner(env.clone())?.require_auth();
        let old = Self::operator(env.clone())?;
        env.storage().instance().set(&DataKey::Operator, &new);
        Self::renew(&env);
        OperatorChanged { old, new }.publish(&env);
        Ok(())
    }

    /// Replaces the address `sweep` sends to. Only the owner.
    pub fn set_treasury(env: Env, new: Address) -> Result<(), Error> {
        Self::owner(env.clone())?.require_auth();
        let old = Self::treasury(env.clone())?;
        env.storage().instance().set(&DataKey::Treasury, &new);
        Self::renew(&env);
        TreasuryChanged { old, new }.publish(&env);
        Ok(())
    }

    pub fn owner(env: Env) -> Result<Address, Error> {
        env.storage()
            .instance()
            .get(&DataKey::Owner)
            .ok_or(Error::NotInitialized)
    }

    pub fn operator(env: Env) -> Result<Address, Error> {
        env.storage()
            .instance()
            .get(&DataKey::Operator)
            .ok_or(Error::NotInitialized)
    }

    pub fn treasury(env: Env) -> Result<Address, Error> {
        env.storage()
            .instance()
            .get(&DataKey::Treasury)
            .ok_or(Error::NotInitialized)
    }

    pub fn version(_env: Env) -> u32 {
        VERSION
    }
}

impl MuxPayVault {
    fn check_amount(amount: i128) -> Result<(), Error> {
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        Ok(())
    }

    /// Keeps the instance (and so the roles) alive. Getters do not call it: they stay read-only.
    /// The Wasm code entry has its own TTL, which the owner renews from outside (see the docs).
    fn renew(env: &Env) {
        env.storage()
            .instance()
            .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
    }

    /// The only external call. It comes last, after every check and every state change, and a failing
    /// transfer (not enough balance, frozen or unauthorized trustline) aborts the whole call.
    fn send(env: &Env, token: &Address, to: &Address, amount: i128) {
        TokenClient::new(env, token).transfer(&env.current_contract_address(), to, &amount);
    }
}

#[cfg(test)]
mod budget;
#[cfg(test)]
mod properties;
#[cfg(test)]
mod test;
