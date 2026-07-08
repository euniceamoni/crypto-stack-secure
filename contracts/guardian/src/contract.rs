use soroban_sdk::{contract, contractimpl, Address, Env, String, Vec};

use crate::events::{AccountFlagged, AccountFrozen, AccountUnfrozen, PolicySet};
use crate::types::{
    AccountStatus, DataKey, Error, FlagRecord, Policy, RiskDecision, TxDetails,
    MAX_ALLOWED_COUNTERPARTIES, MAX_APPROVERS,
};

/// Persistent entries live ~90 days at current testnet ledger times before
/// needing a TTL bump; extend when within ~60 days of expiry.
const PERSISTENT_TTL_THRESHOLD: u32 = 60 * 17280;
const PERSISTENT_TTL_EXTEND_TO: u32 = 90 * 17280;

#[contract]
pub struct Guardian;

#[contractimpl]
impl Guardian {
    /// Deploy-time initialization. `admin` is the Guardian enforcement
    /// service key allowed to flag/freeze accounts.
    pub fn __constructor(env: Env, admin: Address) {
        env.storage().instance().set(&DataKey::Admin, &admin);
    }

    /// Set or replace the risk policy for `account`.
    /// Only the account owner or the contract admin may call.
    pub fn set_policy(
        env: Env,
        caller: Address,
        account: Address,
        policy: Policy,
    ) -> Result<(), Error> {
        caller.require_auth();
        let is_admin = caller == read_admin(&env);
        if caller != account && !is_admin {
            return Err(Error::Unauthorized);
        }
        // Security: while frozen, the account owner must not rewrite the
        // approver set or threshold — that would let a compromised key
        // unfreeze itself. Only the admin may edit a frozen account's policy.
        if !is_admin
            && env
                .storage()
                .persistent()
                .get(&DataKey::Status(account.clone()))
                == Some(AccountStatus::Frozen)
        {
            return Err(Error::AlreadyFrozen);
        }
        validate_policy(&policy)?;

        write_persistent(&env, &DataKey::Policy(account.clone()), &policy);
        // Preserve status across policy updates; default new accounts to Active.
        if !env
            .storage()
            .persistent()
            .has(&DataKey::Status(account.clone()))
        {
            write_persistent(
                &env,
                &DataKey::Status(account.clone()),
                &AccountStatus::Active,
            );
        }

        PolicySet { account, caller }.publish(&env);
        Ok(())
    }

    /// Read-only evaluation of a proposed transaction against the
    /// account's policy and current status.
    pub fn check_transaction(
        env: Env,
        account: Address,
        tx: TxDetails,
    ) -> Result<RiskDecision, Error> {
        let policy = read_policy(&env, &account)?;
        if tx.amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        match Self::get_status(env.clone(), account)? {
            AccountStatus::Frozen => return Ok(RiskDecision::Deny),
            AccountStatus::Flagged => return Ok(RiskDecision::Review),
            AccountStatus::Active => {}
        }
        if tx.amount > policy.max_tx_amount {
            return Ok(RiskDecision::Review);
        }
        if policy.allowlist_mode && !policy.allowed_counterparties.contains(&tx.counterparty) {
            return Ok(RiskDecision::Review);
        }
        Ok(RiskDecision::Allow)
    }

    /// Flag `account` and freeze it. Admin (enforcement service) only.
    pub fn flag_and_freeze(env: Env, account: Address, reason: String) -> Result<(), Error> {
        let admin = read_admin(&env);
        admin.require_auth();

        // No policy means the account was never onboarded — refuse to act.
        read_policy(&env, &account)?;
        if Self::get_status(env.clone(), account.clone())? == AccountStatus::Frozen {
            return Err(Error::AlreadyFrozen);
        }

        let record = FlagRecord {
            reason: reason.clone(),
            flagged_by: admin,
            ledger: env.ledger().sequence(),
            frozen: true,
        };
        write_persistent(&env, &DataKey::Flag(account.clone()), &record);
        write_persistent(
            &env,
            &DataKey::Status(account.clone()),
            &AccountStatus::Frozen,
        );

        AccountFlagged {
            account: account.clone(),
            reason: reason.clone(),
        }
        .publish(&env);
        AccountFrozen { account, reason }.publish(&env);
        Ok(())
    }

    /// Unfreeze `account`. Requires `approvals` to contain at least the
    /// policy's `unfreeze_threshold` distinct configured approvers, each
    /// of which must authorize this call.
    pub fn unfreeze(env: Env, account: Address, approvals: Vec<Address>) -> Result<(), Error> {
        let policy = read_policy(&env, &account)?;
        if Self::get_status(env.clone(), account.clone())? != AccountStatus::Frozen {
            return Err(Error::NotFrozen);
        }

        // Every approval must authorize, belong to the configured approver
        // set, and be distinct. Reject duplicates outright rather than
        // silently deduplicating — a duplicated approval is a caller bug.
        let mut seen: Vec<Address> = Vec::new(&env);
        for approver in approvals.iter() {
            if !policy.approvers.contains(&approver) || seen.contains(&approver) {
                return Err(Error::InvalidApprover);
            }
            approver.require_auth();
            seen.push_back(approver);
        }
        if seen.len() < policy.unfreeze_threshold {
            return Err(Error::ThresholdNotMet);
        }

        write_persistent(
            &env,
            &DataKey::Status(account.clone()),
            &AccountStatus::Active,
        );
        if let Some(mut record) = Self::get_flag(env.clone(), account.clone()) {
            record.frozen = false;
            write_persistent(&env, &DataKey::Flag(account.clone()), &record);
        }

        AccountUnfrozen { account, approvals }.publish(&env);
        Ok(())
    }

    /// Current policy for `account`.
    pub fn get_policy(env: Env, account: Address) -> Result<Policy, Error> {
        read_policy(&env, &account)
    }

    /// Current lifecycle status for `account`.
    pub fn get_status(env: Env, account: Address) -> Result<AccountStatus, Error> {
        env.storage()
            .persistent()
            .get(&DataKey::Status(account))
            .ok_or(Error::PolicyNotFound)
    }

    /// Latest flag record for `account`, if any.
    pub fn get_flag(env: Env, account: Address) -> Option<FlagRecord> {
        env.storage().persistent().get(&DataKey::Flag(account))
    }

    /// The configured admin address.
    pub fn get_admin(env: Env) -> Address {
        read_admin(&env)
    }
}

fn read_admin(env: &Env) -> Address {
    // Set unconditionally by the constructor; absence is unreachable.
    env.storage().instance().get(&DataKey::Admin).unwrap()
}

fn read_policy(env: &Env, account: &Address) -> Result<Policy, Error> {
    env.storage()
        .persistent()
        .get(&DataKey::Policy(account.clone()))
        .ok_or(Error::PolicyNotFound)
}

fn validate_policy(policy: &Policy) -> Result<(), Error> {
    let approver_count = policy.approvers.len();
    if policy.max_tx_amount <= 0
        || policy.unfreeze_threshold == 0
        || policy.unfreeze_threshold > approver_count
        || approver_count > MAX_APPROVERS
        || policy.allowed_counterparties.len() > MAX_ALLOWED_COUNTERPARTIES
    {
        return Err(Error::InvalidPolicy);
    }
    Ok(())
}

fn write_persistent<K, V>(env: &Env, key: &K, value: &V)
where
    K: soroban_sdk::IntoVal<Env, soroban_sdk::Val>,
    V: soroban_sdk::IntoVal<Env, soroban_sdk::Val>,
{
    let storage = env.storage().persistent();
    storage.set(key, value);
    storage.extend_ttl(key, PERSISTENT_TTL_THRESHOLD, PERSISTENT_TTL_EXTEND_TO);
}
