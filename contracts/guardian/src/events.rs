use soroban_sdk::{contractevent, Address, String, Vec};

/// A policy was created or replaced. Data: who set it.
#[contractevent(data_format = "single-value")]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PolicySet {
    #[topic]
    pub account: Address,
    pub caller: Address,
}

/// An account was flagged by the enforcement service. Data: reason.
#[contractevent(data_format = "single-value")]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AccountFlagged {
    #[topic]
    pub account: Address,
    pub reason: String,
}

/// An account was frozen. Data: reason.
#[contractevent(data_format = "single-value")]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AccountFrozen {
    #[topic]
    pub account: Address,
    pub reason: String,
}

/// An account was unfrozen via multi-sig approval. Data: the approvers.
#[contractevent(data_format = "single-value")]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AccountUnfrozen {
    #[topic]
    pub account: Address,
    pub approvals: Vec<Address>,
}
