export type RiskTier = 'low' | 'medium' | 'high';
export type AccountStatus = 'active' | 'flagged' | 'frozen';
export type AutomationLevel = 'manual' | 'notify';
export type FlagStatus = 'pending' | 'approved' | 'dismissed';

export interface MonitoredAccount {
  address: string;
  label: string | null;
  monitoringEnabled: boolean;
  automationLevel: AutomationLevel;
  createdAt: string;
}

export interface StoredTransaction {
  id: number;
  txHash: string;
  account: string;
  counterparty: string;
  direction: 'in' | 'out';
  asset: string;
  amount: string;
  memo: string | null;
  ledger: number;
  occurredAt: string;
}

export interface RiskSignal {
  rule: string;
  score: number;
  detail: string;
}

export interface Flag {
  id: number;
  account: string;
  txHash: string | null;
  score: number;
  tier: RiskTier;
  reasons: RiskSignal[];
  status: FlagStatus;
  createdAt: string;
  resolvedAt: string | null;
  resolvedBy: string | null;
  resolutionNote: string | null;
}

export interface AuditEntry {
  id: number;
  actor: string;
  action: string;
  subject: string;
  details: Record<string, unknown>;
  createdAt: string;
}

/**
 * Whether an account has a policy on-chain. Mirrors `OnboardingState` in
 * backend/src/types.ts. `flag_and_freeze` refuses to act without a policy, so
 * a `not_onboarded` account cannot be enforced against and scores with
 * structuring detection disabled — it must never render as healthy.
 *
 * `unknown` is not a synonym for `not_onboarded`: only a PolicyNotFound
 * contract error proves absence. Any other read failure leaves us unable to
 * answer, and the UI must say so rather than guess.
 */
export type OnboardingState = 'not_onboarded' | 'onboarded' | 'unknown';

export interface PolicyView {
  mirror: {
    account: string;
    maxTxAmount: string | null;
    allowlistMode: boolean;
    allowedCounterparties: string[];
    approvers: string[];
    unfreezeThreshold: number | null;
    status: AccountStatus;
    syncedAt: string | null;
  } | null;
  onChainStatus: AccountStatus | null;
  onboardingState: OnboardingState;
}

/**
 * The policy fields a caller may write. Mirrors `GuardianPolicy` in
 * backend/src/types.ts.
 *
 * UNITS: `maxTxAmount` is a DISPLAY DECIMAL string ('500.0000000'), NOT
 * stroops. The contract stores stroops (i128) and the backend converts at the
 * boundary. Sending stroops from here understates the ceiling by 1e7 and
 * silently disables structuring detection rather than erroring.
 */
export interface GuardianPolicy {
  maxTxAmount: string;
  allowlistMode: boolean;
  allowedCounterparties: string[];
  approvers: string[];
  unfreezeThreshold: number;
}

// ---------------------------------------------------------------------------
// Asset enforcement (does a freeze actually bind?)
// ---------------------------------------------------------------------------

/**
 * Whether Guardian can actually stop an asset moving. Mirrors
 * `EnforcementScope` in backend/src/types.ts.
 *
 * - `binding`  — the trustline's AUTHORIZED flag was cleared; transfers halt.
 * - `advisory` — the freeze is recorded on-chain but not enforced. A claim,
 *                not a control.
 *
 * An advisory freeze that presents as binding is the most dangerous state this
 * system can be in, so this distinction must never be rendered implicitly.
 */
export type EnforcementScope = 'binding' | 'advisory';

export interface ProtectedAsset {
  code: string;
  issuer: string;
  scope: EnforcementScope;
}

export interface AssetEnforcementResult {
  asset: ProtectedAsset;
  scope: EnforcementScope;
  /** Trustline-revocation tx hash; null when advisory (nothing was submitted). */
  txHash: string | null;
  error: string | null;
}

/**
 * The complete outcome of a freeze: the contract record plus what it actually
 * bound. Mirrors `FreezeOutcome` in backend/src/types.ts. `fullyBinding` is
 * false when any held asset could not be halted.
 */
export interface FreezeOutcome {
  contractTxHash: string;
  assetResults: AssetEnforcementResult[];
  fullyBinding: boolean;
}

// ---------------------------------------------------------------------------
// Unfreeze (multi-sig release)
// ---------------------------------------------------------------------------

/**
 * One approver's signature authorizing an unfreeze. Mirrors `UnfreezeApproval`
 * in backend/src/types.ts.
 *
 * `signedXdr` is NOT a signed transaction. It is a base64 XDR
 * `SorobanAuthorizationEntry`, address-scoped to `approver`, whose root
 * invocation is `unfreeze` on the Guardian contract — see `decodeApproval` in
 * backend/src/enforcement/guardianContract.ts, which rejects anything else.
 * Producing one requires the unsigned entry for that exact invocation (nonce
 * and expiry ledger included), which only a simulation of the call can mint.
 */
export interface UnfreezeApproval {
  approver: string;
  signedXdr: string;
}

// ---------------------------------------------------------------------------
// Reviewer identity (SEP-10)
// ---------------------------------------------------------------------------

/**
 * Server-minted SEP-10 challenge awaiting the client's signature. Returned by
 * GET /auth/challenge. The transaction has sequence number 0 and can never be
 * submitted — signing it proves key custody and nothing else.
 */
export interface Sep10Challenge {
  xdr: string;
  nonce: string;
}

/**
 * NOTE: backend/src/types.ts also defines `AuthenticatedReviewer`
 * ({ address, issuedAt, expiresAt }). It is deliberately NOT mirrored here.
 * POST /auth/verify returns `{ token }` and nothing else — the reviewer record
 * stays server-side, inside the token. Declaring the type here would assert a
 * wire shape the server never sends, which is precisely the silent drift these
 * mirrored types exist to prevent. The client knows only the address it proved
 * and the token it holds; the server re-derives the rest on every request.
 */
