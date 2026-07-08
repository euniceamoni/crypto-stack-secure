'use client';

import { useState } from 'react';
import { api } from '@/lib/api';
import { usePolling } from '@/lib/usePolling';
import type { AutomationLevel, MonitoredAccount } from '@/lib/types';

const LEVELS: { value: AutomationLevel; label: string; blurb: string }[] = [
  { value: 'manual', label: 'Manual', blurb: 'A human approves every freeze.' },
  {
    value: 'notify',
    label: 'Notify',
    blurb: 'Auto-freeze at very high confidence; always alerts.',
  },
];

export function AutomationControl({ address }: { address: string }) {
  const { data, refresh } = usePolling<MonitoredAccount[]>(() => api.listAccounts(), 10000);
  const account = data?.find((a) => a.address === address);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const setLevel = async (level: AutomationLevel) => {
    setBusy(true);
    setError(null);
    try {
      await api.setAutomation(address, level);
      refresh();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const requestReview = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.requestReview(address, 'account-owner', 'fast-track appeal via console');
      refresh();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const current = account?.automationLevel ?? 'manual';

  return (
    <div className="panel p-5">
      <h3 className="font-display mb-1 text-base font-bold">Automation Level</h3>
      <p className="mb-4 text-xs text-text-lo">
        Governs whether high-risk transactions freeze automatically or wait for review.
      </p>

      <div className="grid grid-cols-2 gap-2">
        {LEVELS.map((level) => {
          const active = current === level.value;
          return (
            <button
              key={level.value}
              type="button"
              onClick={() => setLevel(level.value)}
              disabled={busy || active}
              className={`rounded-sm border p-3 text-left transition-colors disabled:cursor-default ${
                active
                  ? 'border-accent/60 bg-accent/10'
                  : 'border-line hover:border-line-bright'
              }`}
            >
              <div className="mono flex items-center gap-2 text-sm font-semibold text-text-hi">
                <span
                  className={`h-1.5 w-1.5 rounded-full ${active ? 'bg-accent' : 'bg-text-lo'}`}
                />
                {level.label}
              </div>
              <p className="mt-1 text-[0.6875rem] leading-snug text-text-lo">{level.blurb}</p>
            </button>
          );
        })}
      </div>

      <div className="mt-4 flex items-center justify-between border-t border-line pt-4">
        <span className="eyebrow">appeal a freeze</span>
        <button
          type="button"
          onClick={requestReview}
          disabled={busy}
          className="mono rounded-sm border border-warn/50 bg-warn/10 px-3 py-1.5 text-xs text-warn transition-colors hover:bg-warn/20 disabled:opacity-50"
        >
          Request Fast-Track Review
        </button>
      </div>
      {error && <p className="mt-3 text-xs text-alert">{error}</p>}
    </div>
  );
}
