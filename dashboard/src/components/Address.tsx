'use client';

import { useState } from 'react';
import { shortAddress } from '@/lib/format';

export function Address({ value, full = false }: { value: string; full?: boolean }) {
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    await navigator.clipboard.writeText(value);
    setCopied(true);
    setTimeout(() => setCopied(false), 1200);
  };

  return (
    <button
      type="button"
      onClick={copy}
      title={value}
      className="mono group inline-flex items-center gap-1.5 text-text-mid transition-colors hover:text-accent"
    >
      <span>{full ? value : shortAddress(value)}</span>
      <span className="text-[0.625rem] uppercase tracking-wider text-text-lo opacity-0 transition-opacity group-hover:opacity-100">
        {copied ? 'copied' : 'copy'}
      </span>
    </button>
  );
}
