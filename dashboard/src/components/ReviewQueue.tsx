'use client';

import { useState } from 'react';
import { api, ForbiddenError, UnauthenticatedError } from '@/lib/api';
import { usePolling } from '@/lib/usePolling';
import { relativeTime } from '@/lib/format';
import type { Flag, FreezeOutcome } from '@/lib/types';
import { Address } from './Address';
import { TierBadge, ScoreBar } from './Badges';

/**
 * What a freeze actually stopped.
 *
 * The contract call succeeding only records the freeze; it does not halt
 * anything. Assets are only genuinely halted when Guardian can revoke the
 * holder's trustline authorization, which needs the issuer's key — so most
 * freezes are advisory and the money keeps moving. A reviewer who reads
 * "Approved" and walks away, believing the funds are locked, is the worst
 * outcome this console can produce, so an advisory result is louder than a
 * binding one rather than quieter.
 */
function FreezeReport({
  outcome,
  onDismiss,
}: {
  outcome: FreezeOutcome;
  onDismiss: () => void;
}) {
  const tone = outcome.fullyBinding
    ? 'border-safe/40 bg-safe/10 text-safe'
    : 'border-alert/50 bg-alert/15 text-alert';

  return (
    <div className={`mx-5 my-3 rounded-sm border px-4 py-3 ${tone}`}>
      <div className="flex items-start justify-between gap-3">
        <div className="space-y-1.5">
          <p className="mono text-xs font-semibold uppercase tracking-wider">
            {outcome.fullyBinding
              ? 'Freeze binding — all assets halted'
              : 'Freeze recorded — assets NOT halted'}
          </p>
          {!outcome.fullyBinding && (
            <p className="text-xs text-text-mid">
              The freeze is on-chain and audited, but Guardian cannot revoke authorization
              for the assets below. Funds can still move. Escalate to the issuer.
            </p>
          )}
          <ul className="space-y-1 pt-0.5">
            {outcome.assetResults.map((result) => (
              <li
                key={`${result.asset.code}:${result.asset.issuer}`}
                className="flex items-baseline gap-2 text-xs"
              >
                <span className="mono rounded-sm bg-ink-200 px-1.5 py-0.5 text-text-mid">
                  {result.asset.code}
                </span>
                <span className={result.scope === 'binding' ? 'text-safe' : 'text-alert'}>
                  {result.scope}
                </span>
                {result.error && <span className="text-text-lo">— {result.error}</span>}
              </li>
            ))}
            {outcome.assetResults.length === 0 && (
              // fullyBinding is false for an empty list by design: freezing
              // nothing is not a binding freeze, and must not read as success.
              <li className="text-xs text-text-lo">
                No assets are registered for this account — nothing was halted.
              </li>
            )}
          </ul>
        </div>
        <button
          type="button"
          onClick={onDismiss}
          className="mono shrink-0 text-xs text-text-lo transition-colors hover:text-text-hi"
        >
          ✕
        </button>
      </div>
    </div>
  );
}

export function ReviewQueue() {
  const { data, error, refresh } = usePolling<Flag[]>(() => api.listFlags('pending'), 4000);
  const [working, setWorking] = useState<number | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [lastFreeze, setLastFreeze] = useState<FreezeOutcome | null>(null);

  const act = async (id: number, kind: 'approve' | 'dismiss') => {
    setWorking(id);
    setActionError(null);
    try {
      const note = kind === 'approve' ? 'confirmed via console' : 'dismissed as false positive';
      if (kind === 'approve') {
        // The contract call succeeding does NOT mean the money stopped moving.
        // Surface what was actually bound rather than letting a green path
        // imply enforcement we may not have.
        const { outcome } = await api.approveFlag(id, note);
        setLastFreeze(outcome);
      } else {
        await api.dismissFlag(id, note);
      }
      refresh();
    } catch (err) {
      if (err instanceof UnauthenticatedError) {
        setActionError('Your reviewer session expired. Sign in again to act on flags.');
      } else if (err instanceof ForbiddenError) {
        setActionError('Your address is proven but is not on the reviewer allowlist.');
      } else {
        setActionError((err as Error).message);
      }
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
      {lastFreeze && <FreezeReport outcome={lastFreeze} onDismiss={() => setLastFreeze(null)} />}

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
