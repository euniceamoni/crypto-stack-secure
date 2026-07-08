'use client';

import { useState } from 'react';
import { AccountsFeed } from '@/components/AccountsFeed';
import { AccountDetail } from '@/components/AccountDetail';
import { ReviewQueue } from '@/components/ReviewQueue';
import { AuditLog } from '@/components/AuditLog';
import { WalletConnect } from '@/components/WalletConnect';

export default function Dashboard() {
  const [selected, setSelected] = useState<string | null>(null);
  const [reviewer, setReviewer] = useState('console-operator');

  return (
    <div className="mx-auto min-h-screen max-w-[100rem] px-4 py-6 sm:px-8">
      <header className="mb-8 flex flex-wrap items-end justify-between gap-4 border-b border-line pb-5">
        <div>
          <div className="mb-1 flex items-center gap-3">
            <div className="flex h-8 w-8 items-center justify-center rounded-sm border border-safe/40 bg-safe/10">
              <span className="text-safe">◈</span>
            </div>
            <h1 className="font-display text-3xl font-extrabold tracking-tight">GUARDIAN</h1>
            <span className="mono mt-1 rounded-sm border border-warn/40 bg-warn/10 px-2 py-0.5 text-[0.625rem] font-semibold uppercase tracking-wider text-warn">
              Testnet
            </span>
          </div>
          <p className="mono pl-11 text-xs text-text-lo">
            on-chain transaction monitoring &amp; fraud enforcement — stellar soroban
          </p>
        </div>
        <div className="flex items-center gap-3">
          <div className="flex items-center gap-2">
            <span className="live-dot h-2 w-2 rounded-full bg-safe" />
            <span className="mono text-xs text-text-mid">live</span>
          </div>
          <WalletConnect onConnect={(addr) => setReviewer(addr)} />
        </div>
      </header>

      <main className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        <div className="space-y-4 lg:col-span-4">
          <AccountsFeed selected={selected} onSelect={setSelected} />
          {selected && <AccountDetail address={selected} />}
        </div>

        <div className="space-y-4 lg:col-span-8">
          <ReviewQueue reviewer={reviewer} />
          <div className="h-[28rem]">
            <AuditLog />
          </div>
        </div>
      </main>

      <footer className="mono mt-10 border-t border-line pt-4 text-center text-[0.625rem] uppercase tracking-widest text-text-lo">
        no silent enforcement · every freeze requires human approval · full on-chain audit trail
      </footer>
    </div>
  );
}
