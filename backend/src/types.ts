/** Core domain types shared across listener, scoring, enforcement, and API. */

export type RiskTier = 'low' | 'medium' | 'high';

export type AccountStatus = 'active' | 'flagged' | 'frozen';

export type AutomationLevel = 'manual' | 'notify';

export type Direction = 'in' | 'out';

export interface MonitoredAccount {
  address: string;
  label: string | null;
  monitoringEnabled: boolean;
  automationLevel: AutomationLevel;
  createdAt: Date;
}

/** A payment observed on-chain, normalized for storage and scoring. */
export interface ObservedTransaction {
  txHash: string;
  opId: string;
  account: string;
  counterparty: string;
  direction: Direction;
  asset: string;
  amount: string; // decimal string; never floats for money
  memo: string | null;
  ledger: number;
  occurredAt: Date;
}

export interface StoredTransaction extends ObservedTransaction {
  id: number;
  ingestedAt: Date;
}

/** One heuristic's contribution to a transaction's risk score. */
export interface RiskSignal {
  rule: string;
  score: number;
  detail: string;
}

export interface RiskAssessment {
  score: number;
  tier: RiskTier;
  signals: RiskSignal[];
}

export type FlagStatus = 'pending' | 'approved' | 'dismissed';

export interface Flag {
  id: number;
  account: string;
  txHash: string | null;
  score: number;
  tier: RiskTier;
  reasons: RiskSignal[];
  status: FlagStatus;
  createdAt: Date;
  resolvedAt: Date | null;
  resolvedBy: string | null;
  resolutionNote: string | null;
}

export interface AuditEntry {
  id: number;
  actor: string;
  action: string;
  subject: string;
  details: Record<string, unknown>;
  createdAt: Date;
}

// ---------------------------------------------------------------------------
// On-chain policy (Guardian contract mirror)
// ---------------------------------------------------------------------------

/**
 * A policy as the product sees it.
 *
 * UNITS — read before touching maxTxAmount. Off-chain and on-chain disagree,
 * deliberately, and conversion is not optional:
 *
 * - Off-chain (here, `policy_state.max_tx_amount`, the scoring engine) amounts
 *   are DISPLAY DECIMAL strings — '500.0000000'. This matches what Horizon
 *   reports for a payment, so the scoring engine can compare a policy ceiling
 *   against a transaction amount directly.
 * - On-chain (`Policy.max_tx_amount`, an i128) amounts are STROOPS —
 *   5_000_000_000 for the same 500 XLM.
 *
 * The factor between them is 1e7. Writing a display decimal to the contract
 * without converting understates every ceiling by ten million; reading stroops
 * into the mirror without converting overstates it by the same, and silently
 * disables structuring detection rather than erroring. Use toStroops() in
 * guardianContract.ts when crossing this boundary in either direction.
 */
export interface GuardianPolicy {
  /** Display decimal string (e.g. '500.0000000'), NOT stroops. See above. */
  maxTxAmount: string;
  allowlistMode: boolean;
  allowedCounterparties: string[];
  approvers: string[];
  unfreezeThreshold: number;
}

/**
 * Whether an account has a policy on-chain. `flag_and_freeze` refuses to act
 * without one, so an account that is `not_onboarded` cannot be enforced against
 * and scores with structuring detection disabled — it must never look healthy.
 */
export type OnboardingState = 'not_onboarded' | 'onboarded' | 'unknown';

// ---------------------------------------------------------------------------
// Asset enforcement (does a freeze actually bind?)
// ---------------------------------------------------------------------------

/**
 * Whether Guardian can actually stop an asset moving.
 *
 * - `binding`  — the issuer account is Guardian-signable AND has AUTH_REVOCABLE
 *                set, so clearing the trustline's AUTHORIZED flag really halts
 *                transfers.
 * - `advisory` — Guardian records the freeze on-chain but cannot enforce it.
 *                The contract status flag is a claim, not a control.
 *
 * This distinction must never be implicit: an advisory freeze that presents as
 * binding is the most dangerous state this system can be in.
 */
export type EnforcementScope = 'binding' | 'advisory';

/** An asset Guardian may be able to enforce against, and how far that reaches. */
export interface ProtectedAsset {
  code: string;
  issuer: string;
  scope: EnforcementScope;
}

/** Result of attempting to bind one asset during a freeze. */
export interface AssetEnforcementResult {
  asset: ProtectedAsset;
  scope: EnforcementScope;
  /** Trustline-revocation tx hash; null when advisory (nothing was submitted). */
  txHash: string | null;
  error: string | null;
}

/**
 * The complete outcome of a freeze: the contract record plus what it actually
 * bound. `fullyBinding` is false when any held asset could not be halted.
 */
export interface FreezeOutcome {
  contractTxHash: string;
  assetResults: AssetEnforcementResult[];
  fullyBinding: boolean;
}

// ---------------------------------------------------------------------------
// Unfreeze (multi-sig release)
// ---------------------------------------------------------------------------

/** One approver's signature authorizing an unfreeze. */
export interface UnfreezeApproval {
  approver: string;
  signedXdr: string;
}

// ---------------------------------------------------------------------------
// Reviewer identity (SEP-10)
// ---------------------------------------------------------------------------

/** An address permitted to approve or dismiss flags. */
export interface Reviewer {
  address: string;
  label: string | null;
  addedAt: Date;
}

/** A reviewer identity proven by SEP-10 challenge, not self-asserted. */
export interface AuthenticatedReviewer {
  address: string;
  issuedAt: Date;
  expiresAt: Date;
}
