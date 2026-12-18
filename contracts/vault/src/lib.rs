#![no_std]
//! MuxPayVault skeleton (issue C-02).
//!
//! Only `init` and the getters exist. `withdraw`, `sweep` and role rotation arrive in C-03.
//! The design is in docs/architecture/smart-contract-architecture.md.

use soroban_sdk::{contract, contracterror, contractimpl, contracttype, Address, Env};

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    AlreadyInitialized = 1,
    NotInitialized = 2,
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

#[contract]
pub struct MuxPayVault;

#[contractimpl]
impl MuxPayVault {
    /// Stores the three roles. Callable once.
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

#[cfg(test)]
mod test;
