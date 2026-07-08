'use client';

import { useEffect, useState } from 'react';
import {
  isConnected,
  requestAccess,
  getAddress,
} from '@stellar/freighter-api';
import { shortAddress } from '@/lib/format';

interface WalletConnectProps {
  onConnect?: (address: string) => void;
}

/**
 * Freighter wallet connection. Account owners connect to manage their
 * own policy; the console works read-only without a wallet.
 */
export function WalletConnect({ onConnect }: WalletConnectProps) {
  const [address, setAddress] = useState<string | null>(null);
  const [available, setAvailable] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let active = true;
    isConnected()
      .then((res) => {
        if (active) setAvailable(res.isConnected);
      })
      .catch(() => {
        if (active) setAvailable(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const connect = async () => {
    setBusy(true);
    try {
      const access = await requestAccess();
      if (access.error) throw new Error(access.error.message);
      const result = access.address ? access : await getAddress();
      if (result.address) {
        setAddress(result.address);
        onConnect?.(result.address);
      }
    } catch {
      // User declined or extension unavailable — leave disconnected.
    } finally {
      setBusy(false);
    }
  };

  if (available === false) {
    return (
      <a
        href="https://www.freighter.app/"
        target="_blank"
        rel="noopener noreferrer"
        className="mono rounded-sm border border-line px-3 py-1.5 text-xs text-text-lo transition-colors hover:border-line-bright hover:text-text-mid"
      >
        Install Freighter →
      </a>
    );
  }

  if (address) {
    return (
      <div className="mono flex items-center gap-2 rounded-sm border border-safe/40 bg-safe/10 px-3 py-1.5 text-xs text-safe">
        <span className="h-1.5 w-1.5 rounded-full bg-safe" />
        {shortAddress(address)}
      </div>
    );
  }

  return (
    <button
      type="button"
      onClick={connect}
      disabled={busy || available === null}
      className="mono rounded-sm border border-accent/50 bg-accent/10 px-3 py-1.5 text-xs text-accent transition-colors hover:bg-accent/20 disabled:opacity-50"
    >
      {busy ? 'Connecting…' : 'Connect Freighter'}
    </button>
  );
}
