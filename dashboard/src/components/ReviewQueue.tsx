'use client';

import { useState } from 'react';
import { api } from '@/lib/api';
import { usePolling } from '@/lib/usePolling';
import { relativeTime } from '@/lib/format';
import type { Flag } from '@/lib/types';
import { Address } from './Address';
import { TierBadge, ScoreBar } from './Badges';

export function ReviewQueue({ reviewer }: { reviewer: string }) {
  const { data, error, refresh } = usePolling<Flag[]>(() => api.listFlags('pending'), 4000);
  const [working, setWorking] = useState<number | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const act = async (id: number, kind: 'approve' | 'dismiss') => {
    setWorking(id);
    setActionError(null);
    try {
      const note = kind === 'approve' ? 'confirmed via console' : 'dismissed as false positive';
      if (kind === 'approve') await api.approveFlag(id, reviewer, note);
      else await api.dismissFlag(id, reviewer, note);
      refresh();
    } catch (err) {
      setActionError((err as Error).message);
    } finally {
      setWorking(null);
    }
  };

  const flags = data ?? [];

  return (
    <section className="panel flex flex-col">
      <header className="flex items-center justify-between border-b border-line px-5 py-3.5">
        <div className="flex items-center gap-3">
          <h2 className="font-display text-lg font-bold tracking-tight">Review Queue</h2>
          {flags.length > 0 && (
            <span className="mono rounded-sm bg-alert/15 px-2 py-0.5 text-xs font-semibold text-alert">
              {flags.length} pending
            </span>
          )}
        </div>
        <span className="eyebrow">manual approval required</span>
      </header>

      {error && <p className="px-5 py-3 text-sm text-alert">Backend unreachable: {error}</p>}
      {actionError && <p className="px-5 py-3 text-sm text-alert">{actionError}</p>}

      {flags.length === 0 && !error ? (
        <div className="flex flex-col items-center gap-2 px-5 py-14 text-center">
          <div className="mono text-2xl text-safe">✓</div>
          <p className="text-sm text-text-mid">No transactions awaiting review.</p>
          <p className="eyebrow">the console never freezes without your approval</p>
        </div>
      ) : (
        <ul className="divide-y divide-line">
          {flags.map((flag) => (
            <li key={flag.id} className="rise px-5 py-4">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="space-y-2">
                  <div className="flex items-center gap-2.5">
                    <TierBadge tier={flag.tier} />
                    <ScoreBar score={flag.score} />
                    <span className="eyebrow">{relativeTime(flag.createdAt)}</span>
                  </div>
                  <div className="flex items-center gap-2 text-sm">
                    <span className="text-text-lo">account</span>
                    <Address value={flag.account} />
                  </div>
                  <ul className="space-y-1 pt-1">
                    {flag.reasons.map((signal) => (
                      <li key={signal.rule} className="flex items-baseline gap-2 text-xs">
                        <span className="mono rounded-sm bg-ink-200 px-1.5 py-0.5 text-text-mid">
                          {signal.rule}
                        </span>
                        <span className="text-text-lo">{signal.detail}</span>
                      </li>
                    ))}
                  </ul>
                </div>

                <div className="flex shrink-0 gap-2">
                  <button
                    type="button"
                    onClick={() => act(flag.id, 'dismiss')}
                    disabled={working === flag.id}
                    className="mono rounded-sm border border-line px-3 py-1.5 text-xs text-text-mid transition-colors hover:border-line-bright hover:text-text-hi disabled:opacity-40"
                  >
                    Dismiss
                  </button>
                  <button
                    type="button"
                    onClick={() => act(flag.id, 'approve')}
                    disabled={working === flag.id}
                    className="mono rounded-sm border border-alert/50 bg-alert/15 px-3 py-1.5 text-xs font-semibold text-alert transition-colors hover:bg-alert/25 disabled:opacity-40"
                  >
                    {working === flag.id ? 'Freezing…' : 'Approve & Freeze'}
                  </button>
                </div>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
