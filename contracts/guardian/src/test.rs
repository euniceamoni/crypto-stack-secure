#![cfg(test)]

use soroban_sdk::{
    testutils::{Address as _, Events},
    vec, Address, Env, IntoVal, String, Symbol, Val, Vec,
};

use crate::contract::{Guardian, GuardianClient};
use crate::types::{AccountStatus, Error, Policy, RiskDecision, TxDetails};

const MAX_TX: i128 = 10_000_000_000; // 1000 XLM in stroops

fn setup() -> (Env, GuardianClient<'static>, Address) {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let contract_id = env.register(Guardian, (&admin,));
    let client = GuardianClient::new(&env, &contract_id);
    (env, client, admin)
}

fn policy_with(env: &Env, approvers: &Vec<Address>, threshold: u32) -> Policy {
    Policy {
        max_tx_amount: MAX_TX,
        allowlist_mode: false,
        allowed_counterparties: vec![env],
        approvers: approvers.clone(),
        unfreeze_threshold: threshold,
    }
}

fn simple_policy(env: &Env) -> Policy {
    let approver = Address::generate(env);
    policy_with(env, &vec![env, approver], 1)
}

// ---------------------------------------------------------------- set_policy

#[test]
fn owner_can_set_and_read_policy() {
    let (env, client, _admin) = setup();
    let account = Address::generate(&env);
    let policy = simple_policy(&env);

    client.set_policy(&account, &account, &policy);

    assert_eq!(client.get_policy(&account), policy);
    assert_eq!(client.get_status(&account), AccountStatus::Active);
}

#[test]
fn admin_can_set_policy_for_account() {
    let (env, client, admin) = setup();
    let account = Address::generate(&env);
    let policy = simple_policy(&env);

    client.set_policy(&admin, &account, &policy);

    assert_eq!(client.get_policy(&account), policy);
}

#[test]
fn stranger_cannot_set_policy() {
    let (env, client, _admin) = setup();
    let account = Address::generate(&env);
    let stranger = Address::generate(&env);

    let result = client.try_set_policy(&stranger, &account, &simple_policy(&env));

    assert_eq!(result, Err(Ok(Error::Unauthorized)));
}

#[test]
fn set_policy_rejects_threshold_above_approver_count() {
    let (env, client, _admin) = setup();
    let account = Address::generate(&env);
    let approvers = vec![&env, Address::generate(&env)];
    let policy = policy_with(&env, &approvers, 2); // threshold 2 > 1 approver

    let result = client.try_set_policy(&account, &account, &policy);

    assert_eq!(result, Err(Ok(Error::InvalidPolicy)));
}

#[test]
fn set_policy_rejects_zero_threshold() {
    let (env, client, _admin) = setup();
    let account = Address::generate(&env);
    let policy = policy_with(&env, &vec![&env, Address::generate(&env)], 0);

    let result = client.try_set_policy(&account, &account, &policy);

    assert_eq!(result, Err(Ok(Error::InvalidPolicy)));
}

#[test]
fn set_policy_rejects_nonpositive_max_amount() {
    let (env, client, _admin) = setup();
    let account = Address::generate(&env);
    let mut policy = simple_policy(&env);
    policy.max_tx_amount = 0;

    let result = client.try_set_policy(&account, &account, &policy);

    assert_eq!(result, Err(Ok(Error::InvalidPolicy)));
}

#[test]
fn frozen_account_owner_cannot_rewrite_policy() {
    // Security: a frozen owner must not be able to rewrite the approver set
    // and threshold to unfreeze themselves. Only admin may edit while frozen.
    let (env, client, _admin) = setup();
    let account = Address::generate(&env);
    let attacker = Address::generate(&env);
    client.set_policy(
        &account,
        &account,
        &policy_with(&env, &vec![&env, Address::generate(&env)], 1),
    );
    client.flag_and_freeze(&account, &String::from_str(&env, "compromise"));

    // Owner tries to swap approvers to their own key while frozen.
    let malicious = policy_with(&env, &vec![&env, attacker], 1);
    let result = client.try_set_policy(&account, &account, &malicious);

    assert_eq!(result, Err(Ok(Error::AlreadyFrozen)));
}

#[test]
fn admin_can_still_set_policy_while_frozen() {
    let (env, client, admin) = setup();
    let account = Address::generate(&env);
    client.set_policy(&account, &account, &simple_policy(&env));
    client.flag_and_freeze(&account, &String::from_str(&env, "reason"));

    let updated = policy_with(&env, &vec![&env, Address::generate(&env)], 1);
    client.set_policy(&admin, &account, &updated);

    assert_eq!(client.get_policy(&account), updated);
    // status is unchanged by a policy edit
    assert_eq!(client.get_status(&account), AccountStatus::Frozen);
}

#[test]
fn set_policy_emits_event() {
    let (env, client, _admin) = setup();
    let account = Address::generate(&env);

    client.set_policy(&account, &account, &simple_policy(&env));

    let expected: Vec<(Address, Vec<Val>, Val)> = vec![
        &env,
        (
            client.address.clone(),
            (Symbol::new(&env, "policy_set"), account.clone()).into_val(&env),
            account.into_val(&env), // data: the caller who set the policy
        ),
    ];
    assert_eq!(env.events().all(), expected);
}

// ------------------------------------------------------------ check_transaction

#[test]
fn normal_transaction_is_allowed() {
    let (env, client, _admin) = setup();
    let account = Address::generate(&env);
    client.set_policy(&account, &account, &simple_policy(&env));

    let tx = TxDetails {
        amount: MAX_TX / 2,
        counterparty: Address::generate(&env),
    };

    assert_eq!(client.check_transaction(&account, &tx), RiskDecision::Allow);
}

#[test]
fn oversized_transaction_needs_review() {
    let (env, client, _admin) = setup();
    let account = Address::generate(&env);
    client.set_policy(&account, &account, &simple_policy(&env));

    let tx = TxDetails {
        amount: MAX_TX + 1,
        counterparty: Address::generate(&env),
    };

    assert_eq!(
        client.check_transaction(&account, &tx),
        RiskDecision::Review
    );
}

#[test]
fn allowlist_mode_blocks_unknown_counterparty() {
    let (env, client, _admin) = setup();
    let account = Address::generate(&env);
    let trusted = Address::generate(&env);
    let mut policy = simple_policy(&env);
    policy.allowlist_mode = true;
    policy.allowed_counterparties = vec![&env, trusted.clone()];
    client.set_policy(&account, &account, &policy);

    let to_trusted = TxDetails {
        amount: 100,
        counterparty: trusted,
    };
    let to_unknown = TxDetails {
        amount: 100,
        counterparty: Address::generate(&env),
    };

    assert_eq!(
        client.check_transaction(&account, &to_trusted),
        RiskDecision::Allow
    );
    assert_eq!(
        client.check_transaction(&account, &to_unknown),
        RiskDecision::Review
    );
}

#[test]
fn check_transaction_without_policy_fails() {
    let (env, client, _admin) = setup();
    let tx = TxDetails {
        amount: 100,
        counterparty: Address::generate(&env),
    };

    let result = client.try_check_transaction(&Address::generate(&env), &tx);

    assert_eq!(result, Err(Ok(Error::PolicyNotFound)));
}

#[test]
fn check_transaction_rejects_nonpositive_amount() {
    let (env, client, _admin) = setup();
    let account = Address::generate(&env);
    client.set_policy(&account, &account, &simple_policy(&env));

    let tx = TxDetails {
        amount: 0,
        counterparty: Address::generate(&env),
    };

    assert_eq!(
        client.try_check_transaction(&account, &tx),
        Err(Ok(Error::InvalidAmount))
    );
}

#[test]
fn frozen_account_transactions_are_denied() {
    let (env, client, _admin) = setup();
    let account = Address::generate(&env);
    client.set_policy(&account, &account, &simple_policy(&env));
    client.flag_and_freeze(&account, &String::from_str(&env, "velocity anomaly"));

    let tx = TxDetails {
        amount: 100,
        counterparty: Address::generate(&env),
    };

    assert_eq!(client.check_transaction(&account, &tx), RiskDecision::Deny);
}

// ------------------------------------------------------------- flag_and_freeze

#[test]
fn flag_and_freeze_sets_status_and_records_reason() {
    let (env, client, _admin) = setup();
    let account = Address::generate(&env);
    client.set_policy(&account, &account, &simple_policy(&env));

    let reason = String::from_str(&env, "structuring pattern detected");
    client.flag_and_freeze(&account, &reason);

    assert_eq!(client.get_status(&account), AccountStatus::Frozen);
    let flag = client.get_flag(&account).unwrap();
    assert_eq!(flag.reason, reason);
    assert!(flag.frozen);
}

#[test]
fn flag_and_freeze_emits_flagged_and_frozen_events() {
    let (env, client, _admin) = setup();
    let account = Address::generate(&env);
    client.set_policy(&account, &account, &simple_policy(&env));

    let reason = String::from_str(&env, "reason");
    client.flag_and_freeze(&account, &reason);

    let expected: Vec<(Address, Vec<Val>, Val)> = vec![
        &env,
        (
            client.address.clone(),
            (Symbol::new(&env, "account_flagged"), account.clone()).into_val(&env),
            reason.into_val(&env),
        ),
        (
            client.address.clone(),
            (Symbol::new(&env, "account_frozen"), account.clone()).into_val(&env),
            reason.into_val(&env),
        ),
    ];
    assert_eq!(env.events().all(), expected);
}

#[test]
fn flag_and_freeze_requires_admin_auth() {
    let env = Env::default();
    // No mocked auths: the admin.require_auth() inside must fail.
    let admin = Address::generate(&env);
    let contract_id = env.register(Guardian, (&admin,));
    let client = GuardianClient::new(&env, &contract_id);
    let account = Address::generate(&env);

    let result = client.try_flag_and_freeze(&account, &String::from_str(&env, "x"));

    assert!(result.is_err(), "unauthenticated freeze must be rejected");
}

#[test]
fn freezing_twice_fails() {
    let (env, client, _admin) = setup();
    let account = Address::generate(&env);
    client.set_policy(&account, &account, &simple_policy(&env));
    client.flag_and_freeze(&account, &String::from_str(&env, "first"));

    let result = client.try_flag_and_freeze(&account, &String::from_str(&env, "second"));

    assert_eq!(result, Err(Ok(Error::AlreadyFrozen)));
}

#[test]
fn freezing_account_without_policy_fails() {
    let (env, client, _admin) = setup();

    let result = client.try_flag_and_freeze(&Address::generate(&env), &String::from_str(&env, "x"));

    assert_eq!(result, Err(Ok(Error::PolicyNotFound)));
}

// ------------------------------------------------------------------- unfreeze

fn frozen_account_with_approvers(
    env: &Env,
    client: &GuardianClient,
    threshold: u32,
    approver_count: u32,
) -> (Address, Vec<Address>) {
    let account = Address::generate(env);
    let mut approvers = vec![env];
    for _ in 0..approver_count {
        approvers.push_back(Address::generate(env));
    }
    client.set_policy(&account, &account, &policy_with(env, &approvers, threshold));
    client.flag_and_freeze(&account, &String::from_str(env, "test freeze"));
    (account, approvers)
}

#[test]
fn unfreeze_with_threshold_approvals_succeeds() {
    let (env, client, _admin) = setup();
    let (account, approvers) = frozen_account_with_approvers(&env, &client, 2, 3);

    let approvals = vec![&env, approvers.get(0).unwrap(), approvers.get(1).unwrap()];
    client.unfreeze(&account, &approvals);

    assert_eq!(client.get_status(&account), AccountStatus::Active);
    let flag = client.get_flag(&account).unwrap();
    assert!(!flag.frozen);
}

#[test]
fn unfreeze_emits_unfrozen_event() {
    let (env, client, _admin) = setup();
    let (account, approvers) = frozen_account_with_approvers(&env, &client, 1, 1);

    let approvals = vec![&env, approvers.get(0).unwrap()];
    client.unfreeze(&account, &approvals);

    let expected: Vec<(Address, Vec<Val>, Val)> = vec![
        &env,
        (
            client.address.clone(),
            (Symbol::new(&env, "account_unfrozen"), account.clone()).into_val(&env),
            approvals.into_val(&env), // data: the approvers who authorized
        ),
    ];
    assert_eq!(env.events().all(), expected);
}

#[test]
fn unfreeze_below_threshold_fails() {
    let (env, client, _admin) = setup();
    let (account, approvers) = frozen_account_with_approvers(&env, &client, 2, 3);

    let result = client.try_unfreeze(&account, &vec![&env, approvers.get(0).unwrap()]);

    assert_eq!(result, Err(Ok(Error::ThresholdNotMet)));
    assert_eq!(client.get_status(&account), AccountStatus::Frozen);
}

#[test]
fn unfreeze_with_non_approver_fails() {
    let (env, client, _admin) = setup();
    let (account, approvers) = frozen_account_with_approvers(&env, &client, 2, 2);

    let approvals = vec![
        &env,
        approvers.get(0).unwrap(),
        Address::generate(&env), // not a configured approver
    ];
    let result = client.try_unfreeze(&account, &approvals);

    assert_eq!(result, Err(Ok(Error::InvalidApprover)));
}

#[test]
fn unfreeze_with_duplicate_approvals_fails() {
    let (env, client, _admin) = setup();
    let (account, approvers) = frozen_account_with_approvers(&env, &client, 2, 2);

    let same = approvers.get(0).unwrap();
    let result = client.try_unfreeze(&account, &vec![&env, same.clone(), same]);

    assert_eq!(result, Err(Ok(Error::InvalidApprover)));
}

#[test]
fn unfreeze_active_account_fails() {
    let (env, client, _admin) = setup();
    let account = Address::generate(&env);
    let approver = Address::generate(&env);
    client.set_policy(
        &account,
        &account,
        &policy_with(&env, &vec![&env, approver.clone()], 1),
    );

    let result = client.try_unfreeze(&account, &vec![&env, approver]);

    assert_eq!(result, Err(Ok(Error::NotFrozen)));
}

// --------------------------------------------------------------------- admin

#[test]
fn constructor_stores_admin() {
    let (_env, client, admin) = setup();
    assert_eq!(client.get_admin(), admin);
}
