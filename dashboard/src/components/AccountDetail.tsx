'use client';

import { api } from '@/lib/api';
import { usePolling } from '@/lib/usePolling';
import { formatAmount, relativeTime, shortAddress } from '@/lib/format';
import type { PolicyView, StoredTransaction } from '@/lib/types';
import { Address } from './Address';
import { StatusBadge } from './Badges';
import { AutomationControl } from './AutomationControl';

function PolicyPanel({ address }: { address: string }) {
  const { data } = usePolling<PolicyView>(() => api.accountPolicy(address), 6000);
  const status = data?.onChainStatus;
  const mirror = data?.mirror;

  return (
    <div className="panel p-5">
      <div className="mb-4 flex items-center justify-between">
        <h3 className="font-display text-base font-bold">On-Chain Policy</h3>
        {status ? <StatusBadge status={status} /> : <span className="eyebrow">no policy</span>}
      </div>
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
        <p className="text-sm text-text-lo">
          No policy mirrored yet. Set one via the contract or connect the owner wallet.
        </p>
      )}
      {mirror?.syncedAt && (
        <p className="eyebrow mt-4">synced {relativeTime(mirror.syncedAt)}</p>
      )}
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
  return (
    <div className="space-y-4">
      <div className="flex items-center gap-3">
        <span className="eyebrow">inspecting</span>
        <Address value={address} full />
      </div>
      <PolicyPanel address={address} />
      <AutomationControl address={address} />
      <TransactionsPanel address={address} />
    </div>
  );
}
