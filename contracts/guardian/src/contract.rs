use soroban_sdk::{contract, contractimpl, Address, Env, String, Vec};

use crate::types::{AccountStatus, Error, FlagRecord, Policy, RiskDecision, TxDetails};

#[contract]
pub struct Guardian;

#[contractimpl]
impl Guardian {
    /// Deploy-time initialization. `admin` is the Guardian enforcement
    /// service key allowed to flag/freeze accounts.
    pub fn __constructor(_env: Env, _admin: Address) {
        todo!()
    }

    /// Set or replace the risk policy for `account`.
    /// Only the account owner or the contract admin may call.
    pub fn set_policy(
        _env: Env,
        _caller: Address,
        _account: Address,
        _policy: Policy,
    ) -> Result<(), Error> {
        todo!()
    }

    /// Read-only evaluation of a proposed transaction against the
    /// account's policy and current status.
    pub fn check_transaction(
        _env: Env,
        _account: Address,
        _tx: TxDetails,
    ) -> Result<RiskDecision, Error> {
        todo!()
    }

    /// Flag `account` and freeze it. Admin (enforcement service) only.
    pub fn flag_and_freeze(_env: Env, _account: Address, _reason: String) -> Result<(), Error> {
        todo!()
    }

    /// Unfreeze `account`. Requires `approvals` to contain at least the
    /// policy's `unfreeze_threshold` distinct configured approvers, each
    /// of which must authorize this call.
    pub fn unfreeze(_env: Env, _account: Address, _approvals: Vec<Address>) -> Result<(), Error> {
        todo!()
    }

    /// Current policy for `account`.
    pub fn get_policy(_env: Env, _account: Address) -> Result<Policy, Error> {
        todo!()
    }

    /// Current lifecycle status for `account`.
    pub fn get_status(_env: Env, _account: Address) -> Result<AccountStatus, Error> {
        todo!()
    }

    /// Latest flag record for `account`, if any.
    pub fn get_flag(_env: Env, _account: Address) -> Option<FlagRecord> {
        todo!()
    }

    /// The configured admin address.
    pub fn get_admin(_env: Env) -> Address {
        todo!()
    }
}
