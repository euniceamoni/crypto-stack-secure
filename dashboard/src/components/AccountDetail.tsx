'use client';

import { api } from '@/lib/api';
import { usePolling } from '@/lib/usePolling';
import { formatAmount, relativeTime, shortAddress } from '@/lib/format';
import type { OnboardingState, PolicyView, StoredTransaction } from '@/lib/types';
import { Address } from './Address';
import { StatusBadge } from './Badges';
import { AutomationControl } from './AutomationControl';
import { OnboardingBadge } from './OnboardingBadge';
import { PolicyConfig } from './PolicyConfig';

function PolicyPanel({
  policy,
  onboarding,
  resolved,
}: {
  policy: PolicyView | null;
  onboarding: OnboardingState;
  /** False until the first read settles, so load ≠ "we cannot tell". */
  resolved: boolean;
}) {
  const status = policy?.onChainStatus;
  const mirror = policy?.mirror;

  return (
    <div className="panel p-5">
      <div className="mb-4 flex items-center justify-between gap-3">
        <h3 className="font-display text-base font-bold">On-Chain Policy</h3>
        <div className="flex items-center gap-2">
          {resolved && <OnboardingBadge state={onboarding} />}
          {status && <StatusBadge status={status} />}
        </div>
      </div>

      {resolved && onboarding === 'not_onboarded' && (
        <p className="mb-4 rounded-sm border border-alert/40 bg-alert/10 px-3 py-2 text-xs leading-relaxed text-text-mid">
          <span className="text-alert">This account cannot be frozen.</span> The contract refuses to
          act without a policy, so enforcement dead-ends here and structuring detection is off. Set
          a policy below to close the gap.
        </p>
      )}

      {resolved && onboarding === 'unknown' && (
        <p className="mb-4 rounded-sm border border-dashed border-warn/50 px-3 py-2 text-xs leading-relaxed text-text-mid">
          <span className="text-warn">Onboarding state could not be read.</span> The RPC did not
          answer, so we cannot say whether this account is enforceable. Retry before trusting the
          panel below.
        </p>
      )}

      {mirror ? (
        <dl className="grid grid-cols-2 gap-x-6 gap-y-3 text-sm">
          <div>
            <dt className="eyebrow mb-1">Max Tx</dt>
            <dd className="mono tabular text-text-hi">
              {mirror.maxTxAmount ? formatAmount(mirror.maxTxAmount) : '—'}
            </dd>
          </div>
          <div>
            <dt className="eyebrow mb-1">Allowlist</dt>
            <dd className="mono text-text-hi">{mirror.allowlistMode ? 'ON' : 'off'}</dd>
          </div>
          <div>
            <dt className="eyebrow mb-1">Approvers</dt>
            <dd className="mono tabular text-text-hi">{mirror.approvers.length}</dd>
          </div>
          <div>
            <dt className="eyebrow mb-1">Unfreeze Threshold</dt>
            <dd className="mono tabular text-text-hi">{mirror.unfreezeThreshold ?? '—'}</dd>
          </div>
        </dl>
      ) : (
        <p className="text-sm text-text-lo">No policy mirrored yet.</p>
      )}

      {mirror?.syncedAt && <p className="eyebrow mt-4">synced {relativeTime(mirror.syncedAt)}</p>}
    </div>
  );
}

function TransactionsPanel({ address }: { address: string }) {
  const { data } = usePolling<StoredTransaction[]>(
    () => api.accountTransactions(address, 25),
    5000,
  );
  const txs = data ?? [];

  return (
    <div className="panel flex flex-col">
      <header className="border-b border-line px-5 py-3.5">
        <h3 className="font-display text-base font-bold">Recent Transactions</h3>
      </header>
      {txs.length === 0 ? (
        <p className="px-5 py-8 text-center text-sm text-text-lo">No transactions observed.</p>
      ) : (
        <ul className="divide-y divide-line">
          {txs.map((tx) => (
            <li key={tx.id} className="flex items-center justify-between px-5 py-2.5 text-sm">
              <div className="flex items-center gap-3">
                <span
                  className={`mono text-xs ${tx.direction === 'in' ? 'text-safe' : 'text-warn'}`}
                >
                  {tx.direction === 'in' ? '▼ IN' : '▲ OUT'}
                </span>
                <span className="mono text-text-mid" title={tx.counterparty}>
                  {shortAddress(tx.counterparty)}
                </span>
              </div>
              <div className="flex items-center gap-4">
                <span className="mono tabular text-text-hi">
                  {formatAmount(tx.amount)}{' '}
                  <span className="text-text-lo">
                    {tx.asset === 'native' ? 'XLM' : tx.asset.split(':')[0]}
                  </span>
                </span>
                <span className="eyebrow w-14 text-right">{relativeTime(tx.occurredAt)}</span>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function AccountDetail({ address }: { address: string }) {
  const { data, loading, refresh } = usePolling<PolicyView>(
    () => api.accountPolicy(address),
    6000,
  );

  /* No data yet means the first read is still in flight or it failed — in
     neither case have we established a state, so 'unknown' is the honest
     answer. It is never silently downgraded to 'not_onboarded'. */
  const onboarding: OnboardingState = data?.onboardingState ?? 'unknown';

  /* Suppress the badge until the first read settles: flashing "state unknown"
     during a normal load would cry wolf on a signal that must stay meaningful. */
  const resolved = !loading || data !== null;

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-3">
        <span className="eyebrow">inspecting</span>
        <Address value={address} full />
        {resolved ? <OnboardingBadge state={onboarding} /> : <span className="eyebrow">checking…</span>}
      </div>
      <PolicyPanel policy={data} onboarding={onboarding} resolved={resolved} />
      {resolved && onboarding === 'not_onboarded' && (
        <PolicyConfig
          address={address}
          onSubmit={(policy) => api.setPolicy(address, policy)}
          onSaved={refresh}
        />
      )}
      <AutomationControl address={address} />
      <TransactionsPanel address={address} />
    </div>
  );
}
