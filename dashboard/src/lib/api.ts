import { clearSession, getToken } from './session';
import type {
  AuditEntry,
  Flag,
  FlagStatus,
  FreezeOutcome,
  GuardianPolicy,
  MonitoredAccount,
  PolicyView,
  Sep10Challenge,
  StoredTransaction,
  UnfreezeApproval,
} from './types';

const BASE_URL = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000';

interface Envelope<T> {
  success: boolean;
  data: T | null;
  error: string | null;
}

/**
 * The session is gone or was never proven. Thrown instead of a bare Error so a
 * caller can tell "you must sign in again" apart from "something went wrong" —
 * they demand different things of the user, and a generic failure message would
 * leave a reviewer retrying a button that can never succeed.
 */
export class UnauthenticatedError extends Error {
  constructor(message = 'Session expired — sign in again to continue.') {
    super(message);
    this.name = 'UnauthenticatedError';
  }
}

/**
 * The caller is proven but not on the reviewer allowlist. Distinct from a 401
 * because signing in again cannot fix it — the backend draws this same
 * distinction (see backend/src/auth/middleware.ts) and collapsing it here
 * would hide a revoked reviewer's attempts behind a login prompt.
 */
export class ForbiddenError extends Error {
  constructor(message = 'This address is not an authorized reviewer.') {
    super(message);
    this.name = 'ForbiddenError';
  }
}

interface RequestOptions extends RequestInit {
  /** Attach the reviewer's bearer token. Off by default: opt in per call. */
  authenticated?: boolean;
}

async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const { authenticated, headers, ...init } = options;
  const auth: Record<string, string> = {};

  if (authenticated) {
    const token = getToken();
    // Fail before the round trip. The server would 401 anyway, but asking it
    // to tell us what we already know just delays the same prompt.
    if (!token) throw new UnauthenticatedError('Sign in to perform this action.');
    auth.Authorization = `Bearer ${token}`;
  }

  const res = await fetch(`${BASE_URL}${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...auth, ...headers },
    cache: 'no-store',
  });

  if (res.status === 401) {
    // The token is dead. Drop it so the UI stops presenting the operator as
    // signed in while every action silently fails.
    clearSession();
    throw new UnauthenticatedError();
  }

  const body = (await res.json().catch(() => null)) as Envelope<T> | null;

  if (res.status === 403) {
    throw new ForbiddenError(body?.error ?? undefined);
  }
  if (!res.ok || !body?.success || body.data === null) {
    throw new Error(body?.error ?? `request failed: ${res.status}`);
  }
  return body.data;
}

export const api = {
  // ----- SEP-10 reviewer identity -----

  /**
   * Mint a challenge to prove custody of `address`. The challenge transaction
   * has sequence number 0 and can never be submitted — signing it proves key
   * custody and nothing else.
   */
  getChallenge: (address: string) =>
    request<Sep10Challenge>(`/auth/challenge?address=${encodeURIComponent(address)}`),

  /**
   * Redeem a signed challenge for a session token.
   *
   * Returns the token and nothing else — the server does not echo back the
   * proven reviewer. The caller already knows which address it requested the
   * challenge for, and a challenge is redeemable only by that address's key,
   * so a success here proves that address and no other.
   *
   * A failed proof answers 401 and surfaces as UnauthenticatedError.
   */
  verifyChallenge: (signedXdr: string) =>
    request<{ token: string }>('/auth/verify', {
      method: 'POST',
      body: JSON.stringify({ signedXdr }),
    }),

  // ----- monitored accounts -----

  listAccounts: () => request<MonitoredAccount[]>('/accounts'),

  addAccount: (address: string, label: string | null) =>
    request<MonitoredAccount>('/accounts', {
      method: 'POST',
      body: JSON.stringify({ address, label }),
    }),

  removeAccount: (address: string) =>
    request<{ removed: string }>(`/accounts/${address}`, { method: 'DELETE' }),

  accountTransactions: (address: string, limit = 50) =>
    request<StoredTransaction[]>(`/accounts/${address}/transactions?limit=${limit}`),

  accountPolicy: (address: string) => request<PolicyView>(`/accounts/${address}/policy`),

  /**
   * Write an account's on-chain policy (onboarding). Requires a proven
   * reviewer: without a policy the contract has nothing to enforce against.
   *
   * `policy.maxTxAmount` is a DISPLAY DECIMAL string, not stroops — the
   * backend converts at the contract boundary. See GuardianPolicy in types.ts.
   *
   * Returns the freeze-key tx hash and the policy as stored — NOT a PolicyView.
   * Re-read accountPolicy() if you need the refreshed mirror.
   */
  setPolicy: (address: string, policy: GuardianPolicy) =>
    request<{ onChainTx: string; policy: GuardianPolicy }>(`/accounts/${address}/policy`, {
      method: 'POST',
      authenticated: true,
      body: JSON.stringify(policy),
    }),

  /**
   * Release a frozen account. Each approval must be a SorobanAuthorizationEntry
   * the approver's own wallet signed for this exact invocation; the server
   * validates and pays but cannot synthesize one, and neither can this client.
   *
   * NOT REACHABLE END-TO-END TODAY: no endpoint hands an approver the
   * invocation preimage to sign, so no valid approval can currently be
   * produced. This method is correct and wired; its inputs do not yet exist.
   * See UnfreezePanel.tsx.
   */
  unfreeze: (address: string, approvals: UnfreezeApproval[]) =>
    request<{ onChainTx: string }>(`/accounts/${address}/unfreeze`, {
      method: 'POST',
      authenticated: true,
      body: JSON.stringify({ approvals }),
    }),

  setAutomation: (address: string, level: 'manual' | 'notify') =>
    request<MonitoredAccount>(`/accounts/${address}/automation`, {
      method: 'POST',
      body: JSON.stringify({ level }),
    }),

  requestReview: (address: string, reviewer: string, note: string | null) =>
    request<{ requested: string }>(`/accounts/${address}/request-review`, {
      method: 'POST',
      body: JSON.stringify({ reviewer, note }),
    }),

  // ----- review queue -----

  listFlags: (status: FlagStatus = 'pending') => request<Flag[]>(`/flags?status=${status}`),

  /**
   * Approve a flag, freezing the account on-chain.
   *
   * There is no `reviewer` argument by design. The server takes the reviewer's
   * identity from the SEP-10-proven bearer token and strips any
   * caller-supplied `reviewer` from the body before the handler runs. Sending
   * one would be ignored; accepting one here would imply the caller still
   * chooses who the audit log blames, which was the exact forgery this
   * replaced.
   *
   * Returns the resolved flag, the contract tx hash, and `outcome` — the
   * FreezeOutcome describing what the freeze actually bound. Consult
   * `outcome.fullyBinding` before presenting this as a completed freeze: a
   * contract call that succeeded still may have halted nothing.
   */
  approveFlag: (id: number, note: string | null) =>
    // `outcome` carries whether the freeze actually bound the account's assets.
    // Dropping it from this type would discard fullyBinding, leaving a freeze
    // that halted nothing indistinguishable from one that halted everything —
    // the precise failure the enforcement scope exists to make visible.
    request<{ flag: Flag; onChainTx: string; outcome: FreezeOutcome }>(
      `/flags/${id}/approve`,
      {
        method: 'POST',
        authenticated: true,
        body: JSON.stringify({ note }),
      },
    ),

  /** Dismiss a flag. Reviewer identity comes from the token — see approveFlag. */
  dismissFlag: (id: number, note: string | null) =>
    request<Flag>(`/flags/${id}/dismiss`, {
      method: 'POST',
      authenticated: true,
      body: JSON.stringify({ note }),
    }),

  // ----- denylist -----

  addDenylist: (address: string, reason: string) =>
    request<{ address: string; reason: string }>('/denylist', {
      method: 'POST',
      body: JSON.stringify({ address, reason }),
    }),

  // ----- audit trail -----

  auditLog: (limit = 100) => request<AuditEntry[]>(`/audit?limit=${limit}`),
};
