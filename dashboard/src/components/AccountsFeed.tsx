'use client';

import { useState } from 'react';
import { api } from '@/lib/api';
import { usePolling } from '@/lib/usePolling';
import { relativeTime } from '@/lib/format';
import type { MonitoredAccount } from '@/lib/types';
import { Address } from './Address';

const STELLAR_ADDRESS = /^G[A-Z2-7]{55}$/;

export function AccountsFeed({
  selected,
  onSelect,
}: {
  selected: string | null;
  onSelect: (address: string) => void;
}) {
  const { data, error, refresh } = usePolling<MonitoredAccount[]>(
    () => api.listAccounts(),
    8000,
  );
  const [newAddress, setNewAddress] = useState('');
  const [newLabel, setNewLabel] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);

  const accounts = data ?? [];

  const add = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!STELLAR_ADDRESS.test(newAddress)) {
      setFormError('Not a valid Stellar account address (G…).');
      return;
    }
    setAdding(true);
    setFormError(null);
    try {
      await api.addAccount(newAddress, newLabel || null);
      setNewAddress('');
      setNewLabel('');
      refresh();
    } catch (err) {
      setFormError((err as Error).message);
    } finally {
      setAdding(false);
    }
  };

  return (
    <section className="panel flex flex-col">
      <header className="flex items-center justify-between border-b border-line px-5 py-3.5">
        <h2 className="font-display text-lg font-bold tracking-tight">Monitored Accounts</h2>
        <span className="mono text-xs text-text-lo">{accounts.length} watched</span>
      </header>

      <form onSubmit={add} className="space-y-2 border-b border-line px-5 py-4">
        <div className="flex flex-col gap-2 sm:flex-row">
          <input
            value={newAddress}
            onChange={(e) => setNewAddress(e.target.value.trim())}
            placeholder="G… account address"
            className="mono min-w-0 flex-1 rounded-sm border border-line bg-ink-000 px-3 py-2 text-xs text-text-hi placeholder:text-text-lo focus:border-accent focus:outline-none"
          />
          <input
            value={newLabel}
            onChange={(e) => setNewLabel(e.target.value)}
            placeholder="label (optional)"
            className="min-w-0 flex-1 rounded-sm border border-line bg-ink-000 px-3 py-2 text-xs text-text-hi placeholder:text-text-lo focus:border-accent focus:outline-none sm:max-w-[10rem]"
          />
          <button
            type="submit"
            disabled={adding}
            className="mono rounded-sm border border-accent/50 bg-accent/10 px-4 py-2 text-xs text-accent transition-colors hover:bg-accent/20 disabled:opacity-50"
          >
            {adding ? 'Adding…' : 'Monitor'}
          </button>
        </div>
        {formError && <p className="text-xs text-alert">{formError}</p>}
      </form>

      {error && <p className="px-5 py-3 text-sm text-alert">Backend unreachable: {error}</p>}

      {accounts.length === 0 ? (
        <p className="px-5 py-10 text-center text-sm text-text-lo">
          No accounts monitored yet. Add one above to begin surveillance.
        </p>
      ) : (
        <ul className="divide-y divide-line">
          {accounts.map((account) => {
            const isSelected = account.address === selected;
            return (
              <li
                key={account.address}
                className={`flex items-center justify-between px-5 py-3 transition-colors ${
                  isSelected ? 'bg-ink-150' : 'hover:bg-ink-100'
                }`}
              >
                <div className="min-w-0">
                  {/* Row-select is a button; the address copy control is a
                      sibling button, never nested inside it. */}
                  <button
                    type="button"
                    onClick={() => onSelect(account.address)}
                    className="flex items-center gap-2 text-left"
                  >
                    <span
                      className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                        account.monitoringEnabled ? 'live-dot bg-safe' : 'bg-text-lo'
                      }`}
                    />
                    <span className="truncate text-sm text-text-hi hover:text-accent">
                      {account.label ?? 'Unlabeled account'}
                    </span>
                  </button>
                  <div className="pl-3.5">
                    <Address value={account.address} />
                  </div>
                </div>
                <div className="mono shrink-0 text-right text-[0.625rem] uppercase tracking-wider text-text-lo">
                  <div>{account.automationLevel}</div>
                  <div>{relativeTime(account.createdAt)}</div>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
