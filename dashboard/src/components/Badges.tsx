import type { AccountStatus, RiskTier } from '@/lib/types';

const tierStyles: Record<RiskTier, string> = {
  low: 'text-safe border-safe/40 bg-safe/10',
  medium: 'text-warn border-warn/40 bg-warn/10',
  high: 'text-alert border-alert/40 bg-alert/10',
};

export function TierBadge({ tier }: { tier: RiskTier }) {
  return (
    <span
      className={`mono inline-flex items-center gap-1.5 rounded-sm border px-2 py-0.5 text-[0.6875rem] font-semibold uppercase tracking-wider ${tierStyles[tier]}`}
    >
      <span className="h-1.5 w-1.5 rounded-full bg-current" />
      {tier}
    </span>
  );
}

const statusStyles: Record<AccountStatus, string> = {
  active: 'text-safe border-safe/40',
  flagged: 'text-warn border-warn/40',
  frozen: 'text-alert border-alert/40',
};

export function StatusBadge({ status }: { status: AccountStatus }) {
  return (
    <span
      className={`mono inline-flex items-center rounded-sm border px-2 py-0.5 text-[0.6875rem] font-semibold uppercase tracking-wider ${statusStyles[status]}`}
    >
      {status}
    </span>
  );
}

export function ScoreBar({ score }: { score: number }) {
  const color = score >= 70 ? 'bg-alert' : score >= 40 ? 'bg-warn' : 'bg-safe';
  return (
    <div className="flex items-center gap-2">
      <div className="h-1.5 w-16 overflow-hidden rounded-full bg-ink-200">
        <div className={`h-full ${color}`} style={{ width: `${Math.min(100, score)}%` }} />
      </div>
      <span className="mono tabular text-xs text-text-mid">{score}</span>
    </div>
  );
}
