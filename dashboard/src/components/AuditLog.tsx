'use client';

import { api } from '@/lib/api';
import { usePolling } from '@/lib/usePolling';
import { relativeTime, shortAddress } from '@/lib/format';
import type { AuditEntry } from '@/lib/types';

/** Actions originating from the Guardian contract itself (the on-chain trail). */
const ON_CHAIN_ACTIONS = new Set([
  'policy_set',
  'account_flagged',
  'account_frozen',
  'account_unfrozen',
]);

const actionColor: Record<string, string> = {
  account_frozen: 'text-alert',
  freeze_approved: 'text-alert',
  enforcement_failed: 'text-alert',
  account_flagged: 'text-warn',
  flag_created: 'text-warn',
  account_unfrozen: 'text-safe',
  flag_dismissed: 'text-text-mid',
};

export function AuditLog() {
  const { data, error } = usePolling<AuditEntry[]>(() => api.auditLog(60), 5000);
  const entries = data ?? [];

  return (
    <section className="panel flex h-full flex-col">
      <header className="flex items-center justify-between border-b border-line px-5 py-3.5">
        <h2 className="font-display text-lg font-bold tracking-tight">Audit Trail</h2>
        <span className="eyebrow">every action, on & off chain</span>
      </header>

      {error && <p className="px-5 py-3 text-sm text-alert">Backend unreachable: {error}</p>}

      <ul className="flex-1 divide-y divide-line/60 overflow-y-auto">
        {entries.map((entry) => {
          const onChain = ON_CHAIN_ACTIONS.has(entry.action);
          return (
            <li key={entry.id} className="flex items-center gap-3 px-5 py-2.5 text-xs">
              <span
                className={`mono shrink-0 ${onChain ? 'text-accent' : 'text-text-lo'}`}
                title={onChain ? 'on-chain event' : 'off-chain action'}
              >
                {onChain ? '⛓' : '·'}
              </span>
              <span
                className={`mono w-40 shrink-0 font-semibold ${actionColor[entry.action] ?? 'text-text-mid'}`}
              >
                {entry.action}
              </span>
              <span className="mono flex-1 truncate text-text-lo" title={entry.subject}>
                {shortAddress(entry.subject)}
              </span>
              <span className="text-text-lo">{entry.actor}</span>
              <span className="eyebrow w-14 shrink-0 text-right">
                {relativeTime(entry.createdAt)}
              </span>
            </li>
          );
        })}
        {entries.length === 0 && !error && (
          <li className="px-5 py-8 text-center text-sm text-text-lo">No activity recorded.</li>
        )}
      </ul>
    </section>
  );
}
