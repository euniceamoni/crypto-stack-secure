import type { OnboardingState } from '@/lib/types';

/**
 * The three states are deliberately NOT interchangeable:
 *
 * - `onboarded`     — a policy exists on-chain; enforcement can bind.
 * - `not_onboarded` — proven absent (the contract answered PolicyNotFound).
 *   `flag_and_freeze` will refuse to act and structuring detection is off, so
 *   this is a live enforcement gap, not a neutral "not configured yet".
 * - `unknown`       — the RPC could not answer. We are not entitled to claim
 *   either of the above. Rendering this as `not_onboarded` (or as onboarded)
 *   re-creates the exact "looks monitored, isn't" bug the backend was fixed to
 *   avoid, so it gets its own colour AND its own shape (dashed = indeterminate).
 */
const stateStyles: Record<OnboardingState, string> = {
  onboarded: 'text-safe border-safe/40',
  not_onboarded: 'text-alert border-alert/40 bg-alert/10',
  unknown: 'border-dashed text-warn border-warn/50',
};

const stateLabels: Record<OnboardingState, string> = {
  onboarded: 'onboarded',
  not_onboarded: 'no policy',
  unknown: 'state unknown',
};

/** Hover copy — the badge must be able to explain itself without a docs trip. */
const stateTitles: Record<OnboardingState, string> = {
  onboarded: 'A policy exists on-chain. Freezes and structuring detection can act on this account.',
  not_onboarded:
    'No policy on-chain. flag_and_freeze will refuse to act (PolicyNotFound) and structuring detection is disabled. This account is NOT enforceable.',
  unknown:
    'Could not reach the RPC to check for a policy. This account may or may not be enforceable — retry before trusting either answer.',
};

interface OnboardingBadgeProps {
  state: OnboardingState;
}

export function OnboardingBadge({ state }: OnboardingBadgeProps) {
  return (
    <span
      title={stateTitles[state]}
      className={`mono inline-flex items-center gap-1.5 rounded-sm border px-2 py-0.5 text-[0.6875rem] font-semibold uppercase tracking-wider ${stateStyles[state]}`}
    >
      {/* Solid dot = a settled answer; hollow ring = we could not determine one. */}
      <span
        className={`h-1.5 w-1.5 rounded-full ${
          state === 'unknown' ? 'border border-current' : 'bg-current'
        }`}
      />
      {stateLabels[state]}
    </span>
  );
}
