use soroban_sdk::{contracterror, contracttype, Address, String, Vec};

/// Maximum number of counterparties a policy allowlist may hold.
/// Bounds storage entry size and keeps check_transaction O(n) small.
pub const MAX_ALLOWED_COUNTERPARTIES: u32 = 100;

/// Maximum number of approvers configurable for unfreeze.
pub const MAX_APPROVERS: u32 = 20;

/// Lifecycle status of a monitored account.
#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum AccountStatus {
    /// Normal operation; transactions evaluated against policy.
    Active = 0,
    /// Suspicious activity recorded; not yet frozen.
    Flagged = 1,
    /// Enforcement applied; requires multi-sig unfreeze.
    Frozen = 2,
}

/// Per-account risk policy stored on-chain.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Policy {
    /// Maximum single-transaction amount (in stroops / smallest asset unit).
    pub max_tx_amount: i128,
    /// When true, only counterparties in `allowed_counterparties` pass.
    /// When false, the list is advisory and not enforced.
    pub allowlist_mode: bool,
    /// Counterparties permitted when `allowlist_mode` is on.
    pub allowed_counterparties: Vec<Address>,
    /// Addresses whose approval counts toward unfreezing.
    pub approvers: Vec<Address>,
    /// How many distinct approver signatures an unfreeze requires.
    pub unfreeze_threshold: u32,
}

/// Result of a read-only policy evaluation for a proposed transaction.
#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum RiskDecision {
    /// Transaction conforms to the account's policy.
    Allow = 0,
    /// Transaction violates policy and should be reviewed.
    Review = 1,
    /// Account is frozen; transaction must not proceed.
    Deny = 2,
}

/// Transaction details submitted for policy evaluation.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct TxDetails {
    pub amount: i128,
    pub counterparty: Address,
}

/// Record of a flag/freeze action, kept for the audit trail.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FlagRecord {
    pub reason: String,
    pub flagged_by: Address,
    pub ledger: u32,
    pub frozen: bool,
}

/// Contract storage keys.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum DataKey {
    /// Contract admin (the Guardian enforcement service key).
    Admin,
    /// Policy for a monitored account.
    Policy(Address),
    /// Current status for a monitored account.
    Status(Address),
    /// Latest flag record for a monitored account.
    Flag(Address),
}

#[contracterror]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Error {
    /// Contract already initialized.
    AlreadyInitialized = 1,
    /// Contract not initialized.
    NotInitialized = 2,
    /// Caller lacks permission for this operation.
    Unauthorized = 3,
    /// No policy exists for the account.
    PolicyNotFound = 4,
    /// Policy fields are invalid (e.g. threshold > approvers, oversized lists).
    InvalidPolicy = 5,
    /// Account is not frozen, so it cannot be unfrozen.
    NotFrozen = 6,
    /// Account is already frozen.
    AlreadyFrozen = 7,
    /// Unfreeze approvals do not meet the configured threshold.
    ThresholdNotMet = 8,
    /// An approval came from an address not in the approver set, or was duplicated.
    InvalidApprover = 9,
    /// Amounts must be positive.
    InvalidAmount = 10,
}
