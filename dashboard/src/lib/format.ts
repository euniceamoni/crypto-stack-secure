import type { RiskTier } from './types';

/** Shorten a Stellar address for display: GDOZ…72KJL. */
export function shortAddress(address: string): string {
  if (address.length <= 12) return address;
  return `${address.slice(0, 4)}…${address.slice(-5)}`;
}

/** Trim trailing zeros from a 7-decimal stroop-scaled amount string. */
export function formatAmount(amount: string): string {
  const n = Number(amount);
  if (!Number.isFinite(n)) return amount;
  return n.toLocaleString('en-US', { maximumFractionDigits: 7 });
}

export function relativeTime(iso: string): string {
  const then = new Date(iso).getTime();
  const secondsAgo = Math.round((Date.now() - then) / 1000);
  if (secondsAgo < 60) return `${secondsAgo}s ago`;
  const minutes = Math.floor(secondsAgo / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

export const tierLabel: Record<RiskTier, string> = {
  low: 'LOW',
  medium: 'MEDIUM',
  high: 'HIGH',
};
