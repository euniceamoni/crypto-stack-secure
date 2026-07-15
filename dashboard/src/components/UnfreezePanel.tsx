'use client';

import { useCallback, useMemo, useState, useSyncExternalStore } from 'react';
import { api } from '@/lib/api';
import { usePolling } from '@/lib/usePolling';
import { getProvenAddress, subscribe } from '@/lib/session';
import { shortAddress } from '@/lib/format';
import type { PolicyView, UnfreezeApproval } from '@/lib/types';

/**
 * Multi-sig release for a frozen account.
 *
 * A false positive — an innocent account frozen — is this system's stated
 * worst-case failure, and this panel is its remedy. The contract's `unfreeze`
 * is careful and fully tested (distinct approvers, threshold, duplicate
 * rejection); it is also, today, unreachable from the product. This panel
 * makes the state of a release legible and stops exactly where the plumbing
 * stops.
 *
 * THE GAP — read before "fixing" the disabled button:
 *
 * `UnfreezeApproval.signedXdr` is not a signed transaction. It is a base64
 * `SorobanAuthorizationEntry`, address-scoped to the approver, whose root
 * invocation is `unfreeze(account, approvers)` on the Guardian contract with a
 * live nonce and expiry ledger. `decodeApproval` in
 * backend/src/enforcement/guardianContract.ts rejects anything that is not
 * precisely that, and it is right to.
 *
 * Minting the *unsigned* entry an approver's wallet would sign requires
 * simulating that invocation against Soroban RPC. Nothing in the backend
 * exposes it — there is no unfreeze route at all — and this dashboard is
 * configured with only NEXT_PUBLIC_API_URL: no contract ID, no RPC URL. So the
 * preimage cannot be obtained here, by the server, or by the browser.
 *
 * Rather than render a button that opens Freighter and produces a signature
 * over the wrong thing — which the backend would reject after the operator
 * believed they had released the account — the signing action is disabled and
 * says why. `api.unfreeze()` and the progress machinery below are real and
 * wired; they light up unchanged the moment an endpoint hands out the entry.
 * A UI that lies about being able to release a wrongly-frozen account is worse
 * than no UI.
 */

/** True once an endpoint can hand an approver the invocation preimage to sign. */
const APPROVAL_SIGNING_AVAILABLE = false;

function useProvenAddress() {
  return useSyncExternalStore(subscribe, getProvenAddress, () => null);
}

export function UnfreezePanel({ address }: { address: string }) {
  const fetcher = useCallback(() => api.accountPolicy(address), [address]);
  const { data, error } = usePolling<PolicyView>(fetcher, 10000);
  const provenAddress = useProvenAddress();

  // Approvals collected this session. Always empty today — see THE GAP. Kept
  // as real state so the progress readout is driven by the same value that
  // will drive it once signing works, rather than by a placeholder.
  const [approvals] = useState<UnfreezeApproval[]>([]);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const mirror = data?.mirror ?? null;
  const frozen = data?.onChainStatus === 'frozen';
  const approvers = useMemo(() => mirror?.approvers ?? [], [mirror]);
  const threshold = mirror?.unfreezeThreshold ?? null;

  const signedBy = useMemo(
    () => new Set(approvals.map((approval) => approval.approver)),
    [approvals],
  );
  const collected = signedBy.size;
  const met = threshold !== null && collected >= threshold;

  const submit = async () => {
    setSubmitting(true);
    setSubmitError(null);
    try {
      await api.unfreeze(address, approvals);
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : 'Unfreeze failed.');
    } finally {
      setSubmitting(false);
    }
  };

  if (error) {
    return (
      <div className="panel p-5">
        <h3 className="font-display mb-1 text-base font-bold">Unfreeze</h3>
        <p className="mono text-xs text-alert">Could not read policy: {error}</p>
      </div>
    );
  }

  // Not frozen: say so plainly and stop. A release UI on a healthy account is
  // noise that trains operators to ignore this panel when it matters.
  if (data && !frozen) {
    return (
      <div className="panel p-5">
        <div className="flex items-center justify-between">
          <h3 className="font-display text-base font-bold">Unfreeze</h3>
          <span className="mono flex items-center gap-2 text-xs text-safe">
            <span className="h-1.5 w-1.5 rounded-full bg-safe" />
            not frozen
          </span>
        </div>
        <p className="mt-2 text-xs text-text-lo">
          This account is not frozen. Release requires no action.
        </p>
      </div>
    );
  }

  return (
    <div className="panel p-5">
      <div className="mb-1 flex items-center justify-between">
        <h3 className="font-display text-base font-bold">Unfreeze</h3>
        <span className="mono flex items-center gap-2 rounded-sm border border-alert/40 bg-alert/10 px-2 py-0.5 text-[0.625rem] font-semibold uppercase tracking-wider text-alert">
          <span className="h-1.5 w-1.5 rounded-full bg-alert" />
          frozen
        </span>
      </div>
      <p className="mb-4 text-xs text-text-lo">
        Releasing a frozen account requires a threshold of approvers to each sign, independently.
      </p>

      {/* Threshold progress. Explicit counts — an operator must never have to
          infer how many more signatures a release needs. */}
      <div className="mb-4 rounded-sm border border-line bg-ink-000/40 p-3">
        <div className="flex items-baseline justify-between">
          <span className="eyebrow">threshold</span>
          {threshold === null ? (
            <span className="mono text-xs text-text-lo">unknown</span>
          ) : (
            <span className="mono tabular text-sm text-text-hi">
              <span className={met ? 'text-safe' : 'text-warn'}>{collected}</span>
              <span className="text-text-lo"> of {threshold} approvals collected</span>
            </span>
          )}
        </div>

        {threshold !== null && (
          <>
            <div
              className="mt-2.5 flex gap-1"
              role="progressbar"
              aria-valuenow={collected}
              aria-valuemin={0}
              aria-valuemax={threshold}
              aria-label={`${collected} of ${threshold} unfreeze approvals collected`}
            >
              {Array.from({ length: threshold }, (_, i) => (
                <span
                  key={i}
                  className={`h-1 flex-1 rounded-full ${
                    i < collected ? (met ? 'bg-safe' : 'bg-warn') : 'bg-line-bright'
                  }`}
                />
              ))}
            </div>
            {!met && (
              <p className="mono mt-2 text-[0.625rem] text-text-lo">
                {threshold - collected} more{' '}
                {threshold - collected === 1 ? 'approval' : 'approvals'} required.
              </p>
            )}
          </>
        )}
      </div>

      {/* Approver roster. Real data from the on-chain policy mirror. */}
      <div className="mb-4">
        <span className="eyebrow">approvers on policy</span>
        {approvers.length === 0 ? (
          <p className="mono mt-2 text-xs text-warn">
            No approvers are set on this account&apos;s policy. It cannot be released by threshold
            until approvers are configured.
          </p>
        ) : (
          <ul className="mt-2 space-y-1.5">
            {approvers.map((approver) => {
              const signed = signedBy.has(approver);
              const isYou = provenAddress === approver;
              return (
                <li
                  key={approver}
                  className="flex items-center justify-between rounded-sm border border-line px-2.5 py-2"
                >
                  <span className="mono flex items-center gap-2 text-xs text-text-mid">
                    <span
                      className={`h-1.5 w-1.5 rounded-full ${signed ? 'bg-safe' : 'bg-line-bright'}`}
                    />
                    {shortAddress(approver)}
                    {isYou && (
                      <span className="eyebrow !text-[0.5625rem] text-accent">you</span>
                    )}
                  </span>
                  <span className="mono text-[0.625rem] uppercase tracking-wider text-text-lo">
                    {signed ? <span className="text-safe">signed</span> : 'awaiting'}
                  </span>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {/* The honest stop. This is not a styling choice — it is the boundary. */}
      {!APPROVAL_SIGNING_AVAILABLE && (
        <div className="mb-4 rounded-sm border border-warn/40 bg-warn/10 p-3">
          <div className="eyebrow mb-1.5 text-warn">approval signing unavailable</div>
          <p className="text-xs leading-relaxed text-text-mid">
            Approvers cannot sign from this console yet. An approval must authorize one exact
            contract invocation, and nothing in Guardian currently hands a wallet that invocation to
            sign — so no signature collected here could be valid.
          </p>
          <p className="mt-2 text-xs leading-relaxed text-text-mid">
            Until that endpoint exists, release this account with the CLI, which assembles the
            approvals directly. Everything above reflects live on-chain policy and is accurate.
          </p>
        </div>
      )}

      <div className="flex items-center justify-between border-t border-line pt-4">
        <span className="eyebrow">
          {met ? 'threshold met' : 'threshold not met'}
        </span>
        <button
          type="button"
          onClick={submit}
          disabled={!APPROVAL_SIGNING_AVAILABLE || !met || submitting || !provenAddress}
          title={
            !APPROVAL_SIGNING_AVAILABLE
              ? 'Approval signing is not available yet — no valid approvals can be collected.'
              : !provenAddress
                ? 'Sign in to submit a release.'
                : !met
                  ? 'Collect the required approvals first.'
                  : 'Submit the collected approvals on-chain.'
          }
          className="mono rounded-sm border border-safe/50 bg-safe/10 px-3 py-1.5 text-xs text-safe transition-colors hover:bg-safe/20 focus-visible:outline focus-visible:outline-1 focus-visible:outline-offset-2 focus-visible:outline-safe disabled:cursor-not-allowed disabled:border-line disabled:bg-transparent disabled:text-text-lo"
        >
          {submitting ? 'Submitting…' : 'Submit Release'}
        </button>
      </div>

      {submitError && <p className="mono mt-3 text-xs text-alert">{submitError}</p>}
    </div>
  );
}
