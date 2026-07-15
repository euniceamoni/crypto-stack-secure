'use client';

import { useState } from 'react';
import type { GuardianPolicy } from '@/lib/types';

/* Limits copied from contracts/guardian/src/types.rs. Kept in sync by hand:
   the contract is the authority and rejects violations with InvalidPolicy —
   these exist so the user finds out before paying for a failed transaction. */
const MAX_APPROVERS = 20;
const MAX_ALLOWED_COUNTERPARTIES = 100;

/* Same grammar as toStroops() in backend/src/enforcement/guardianContract.ts:
   a positive decimal with at most 7 places. Anything finer than a stroop is
   rejected rather than truncated — truncation would set a ceiling the operator
   never asked for. */
const DECIMAL_AMOUNT = /^(\d+)(?:\.(\d{1,7}))?$/;

/* Shape check only: a Stellar public key is 'G' + 55 base32 chars. This does
   NOT verify the CRC16 checksum, so a corrupted-but-well-shaped key still
   reaches the contract. Catching that client-side would mean pulling all of
   @stellar/stellar-sdk into this bundle; the backend and contract reject it
   regardless. Typos in length/alphabet — the common case — are caught here. */
const STELLAR_PUBLIC_KEY = /^G[A-Z2-7]{55}$/;

/**
 * `saved` carries the contract tx hash the write produced — the only thing the
 * response actually proves. Whether the account is now *enforceable* is a
 * separate read (the onboarding badge above), so this panel reports the
 * transaction and lets the refreshed badge speak to enforcement.
 */
type SubmitState =
  | { kind: 'idle' }
  | { kind: 'pending' }
  | { kind: 'saved'; tx: string }
  | { kind: 'failed'; message: string };

type FieldErrors = Partial<Record<keyof GuardianPolicy, string>>;

/** Split a textarea into addresses. Tolerates newlines, commas and stray spaces. */
function parseAddressList(raw: string): string[] {
  return raw
    .split(/[\s,]+/)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function describeBadAddresses(addresses: string[], label: string): string | undefined {
  const invalid = addresses.filter((address) => !STELLAR_PUBLIC_KEY.test(address));
  if (invalid.length === 0) return undefined;
  return `${invalid.length} invalid ${label} address${invalid.length > 1 ? 'es' : ''}: ${invalid
    .map((address) => `"${address}"`)
    .join(', ')}`;
}

/**
 * Mirrors validate_policy() in contracts/guardian/src/contract.rs. Every rule
 * here is one the contract enforces anyway; this only moves the rejection
 * before the transaction is signed and paid for.
 */
function validate(policy: GuardianPolicy): FieldErrors {
  const errors: FieldErrors = {};

  if (!DECIMAL_AMOUNT.test(policy.maxTxAmount.trim())) {
    errors.maxTxAmount = 'Enter a positive amount with at most 7 decimal places (e.g. 500.0000000).';
  } else if (Number(policy.maxTxAmount) <= 0) {
    // Contract: max_tx_amount <= 0 is InvalidPolicy. '0' matches the grammar.
    errors.maxTxAmount = 'Amount must be greater than zero.';
  }

  const badApprovers = describeBadAddresses(policy.approvers, 'approver');
  const uniqueApprovers = new Set(policy.approvers);
  if (policy.approvers.length === 0) {
    errors.approvers = 'At least one approver is required — an account with none can never be unfrozen.';
  } else if (badApprovers) {
    errors.approvers = badApprovers;
  } else if (uniqueApprovers.size !== policy.approvers.length) {
    // Not InvalidPolicy, but unfreeze() counts DISTINCT approvers, so
    // duplicates inflate the list without making the threshold reachable.
    errors.approvers = 'Duplicate approvers — unfreeze counts distinct signatures only.';
  } else if (policy.approvers.length > MAX_APPROVERS) {
    errors.approvers = `At most ${MAX_APPROVERS} approvers (got ${policy.approvers.length}).`;
  }

  if (!Number.isInteger(policy.unfreezeThreshold) || policy.unfreezeThreshold < 1) {
    errors.unfreezeThreshold = 'Threshold must be at least 1.';
  } else if (policy.unfreezeThreshold > policy.approvers.length) {
    errors.unfreezeThreshold = `Threshold cannot exceed the ${policy.approvers.length} approver${
      policy.approvers.length === 1 ? '' : 's'
    } configured — the account could never be unfrozen.`;
  }

  const badCounterparties = describeBadAddresses(policy.allowedCounterparties, 'counterparty');
  if (badCounterparties) {
    errors.allowedCounterparties = badCounterparties;
  } else if (policy.allowedCounterparties.length > MAX_ALLOWED_COUNTERPARTIES) {
    errors.allowedCounterparties = `At most ${MAX_ALLOWED_COUNTERPARTIES} counterparties (got ${policy.allowedCounterparties.length}).`;
  }

  return errors;
}

interface PolicyConfigProps {
  address: string;
  /** Resolves with the contract tx hash once the policy write is confirmed. */
  onSubmit: (policy: GuardianPolicy) => Promise<{ onChainTx: string }>;
  /** Called after a successful write so the parent can re-read the mirror. */
  onSaved?: () => void;
}

const fieldLabel = 'eyebrow mb-1.5 block';
const fieldBox =
  'mono w-full rounded-sm border border-line bg-ink-000 px-2.5 py-1.5 text-sm text-text-hi transition-colors placeholder:text-text-lo/60 hover:border-line-bright focus:border-accent/60 focus:outline-none disabled:opacity-50';

export function PolicyConfig({ address, onSubmit, onSaved }: PolicyConfigProps) {
  const [maxTxAmount, setMaxTxAmount] = useState('');
  const [allowlistMode, setAllowlistMode] = useState(false);
  const [counterpartiesRaw, setCounterpartiesRaw] = useState('');
  const [approversRaw, setApproversRaw] = useState('');
  const [thresholdRaw, setThresholdRaw] = useState('1');
  const [errors, setErrors] = useState<FieldErrors>({});
  const [submit, setSubmit] = useState<SubmitState>({ kind: 'idle' });

  const approvers = parseAddressList(approversRaw);
  const allowedCounterparties = parseAddressList(counterpartiesRaw);
  const pending = submit.kind === 'pending';

  /* Allowlist on + empty list denies every counterparty. The contract permits
     it and it may be deliberate, so warn rather than block. */
  const deniesEverything = allowlistMode && allowedCounterparties.length === 0;

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const policy: GuardianPolicy = {
      maxTxAmount: maxTxAmount.trim(),
      allowlistMode,
      allowedCounterparties,
      approvers,
      unfreezeThreshold: Number(thresholdRaw),
    };

    const found = validate(policy);
    setErrors(found);
    if (Object.keys(found).length > 0) {
      setSubmit({ kind: 'idle' });
      return;
    }

    setSubmit({ kind: 'pending' });
    try {
      const result = await onSubmit(policy);
      setSubmit({ kind: 'saved', tx: result.onChainTx });
      onSaved?.();
    } catch (err) {
      setSubmit({ kind: 'failed', message: (err as Error).message });
    }
  };

  return (
    <form onSubmit={handleSubmit} className="panel p-5">
      <h3 className="font-display mb-1 text-base font-bold">Set On-Chain Policy</h3>
      <p className="mb-5 text-xs leading-relaxed text-text-lo">
        Writes a policy to the Guardian contract for this account. Until this lands,{' '}
        <span className="text-warn">freezes cannot be enforced</span> and structuring detection
        stays disabled. This is a real transaction and costs a fee.
      </p>

      <div className="space-y-4">
        <div>
          <label htmlFor="policy-max-tx" className={fieldLabel}>
            Max Tx Amount — XLM
          </label>
          <input
            id="policy-max-tx"
            value={maxTxAmount}
            onChange={(e) => setMaxTxAmount(e.target.value)}
            disabled={pending}
            inputMode="decimal"
            placeholder="500.0000000"
            aria-describedby="policy-max-tx-hint"
            className={`${fieldBox} tabular`}
          />
          <p id="policy-max-tx-hint" className="mt-1.5 text-[0.6875rem] leading-snug text-text-lo">
            Decimal XLM, up to 7 places — <span className="mono text-text-mid">500.0000000</span>{' '}
            means 500 XLM. Not stroops.
          </p>
          {errors.maxTxAmount && <p className="mt-1.5 text-xs text-alert">{errors.maxTxAmount}</p>}
        </div>

        <div>
          <span className={fieldLabel}>Allowlist Mode</span>
          <div className="grid grid-cols-2 gap-2">
            {[
              { value: false, label: 'Off', blurb: 'Counterparty list is advisory only.' },
              { value: true, label: 'On', blurb: 'Only listed counterparties pass.' },
            ].map((option) => {
              const active = allowlistMode === option.value;
              return (
                <button
                  key={option.label}
                  type="button"
                  onClick={() => setAllowlistMode(option.value)}
                  disabled={pending || active}
                  aria-pressed={active}
                  className={`rounded-sm border p-3 text-left transition-colors disabled:cursor-default ${
                    active ? 'border-accent/60 bg-accent/10' : 'border-line hover:border-line-bright'
                  }`}
                >
                  <div className="mono flex items-center gap-2 text-sm font-semibold text-text-hi">
                    <span
                      className={`h-1.5 w-1.5 rounded-full ${active ? 'bg-accent' : 'bg-text-lo'}`}
                    />
                    {option.label}
                  </div>
                  <p className="mt-1 text-[0.6875rem] leading-snug text-text-lo">{option.blurb}</p>
                </button>
              );
            })}
          </div>
        </div>

        <div>
          <label htmlFor="policy-counterparties" className={fieldLabel}>
            Allowed Counterparties · {allowedCounterparties.length}/{MAX_ALLOWED_COUNTERPARTIES}
          </label>
          <textarea
            id="policy-counterparties"
            value={counterpartiesRaw}
            onChange={(e) => setCounterpartiesRaw(e.target.value)}
            disabled={pending}
            rows={3}
            spellCheck={false}
            placeholder="G… (one address per line)"
            className={`${fieldBox} resize-y text-xs leading-relaxed`}
          />
          {deniesEverything && (
            <p className="mt-1.5 text-xs text-warn">
              Allowlist is on with an empty list — every counterparty will be denied.
            </p>
          )}
          {errors.allowedCounterparties && (
            <p className="mt-1.5 text-xs text-alert">{errors.allowedCounterparties}</p>
          )}
        </div>

        <div>
          <label htmlFor="policy-approvers" className={fieldLabel}>
            Approvers · {approvers.length}/{MAX_APPROVERS}
          </label>
          <textarea
            id="policy-approvers"
            value={approversRaw}
            onChange={(e) => setApproversRaw(e.target.value)}
            disabled={pending}
            rows={3}
            spellCheck={false}
            placeholder="G… (one address per line)"
            className={`${fieldBox} resize-y text-xs leading-relaxed`}
          />
          {errors.approvers && <p className="mt-1.5 text-xs text-alert">{errors.approvers}</p>}
        </div>

        <div>
          <label htmlFor="policy-threshold" className={fieldLabel}>
            Unfreeze Threshold
          </label>
          <input
            id="policy-threshold"
            value={thresholdRaw}
            onChange={(e) => setThresholdRaw(e.target.value)}
            disabled={pending}
            inputMode="numeric"
            aria-describedby="policy-threshold-hint"
            className={`${fieldBox} tabular max-w-24`}
          />
          <p id="policy-threshold-hint" className="mt-1.5 text-[0.6875rem] leading-snug text-text-lo">
            Distinct approver signatures required to unfreeze. Must be between 1 and the number of
            approvers.
          </p>
          {errors.unfreezeThreshold && (
            <p className="mt-1.5 text-xs text-alert">{errors.unfreezeThreshold}</p>
          )}
        </div>
      </div>

      <div className="mt-5 flex items-center justify-between gap-4 border-t border-line pt-4">
        {/* The submit result owns this slot: the user must never be left guessing
            whether an on-chain write landed. */}
        <div className="min-w-0 text-xs">
          {submit.kind === 'pending' && (
            <span className="mono text-text-mid">
              <span className="live-dot mr-1.5 inline-block h-1.5 w-1.5 rounded-full bg-accent align-middle" />
              Submitting to the contract — do not close this panel.
            </span>
          )}
          {/* Reports the transaction only. Enforceability is a separate read —
              the onboarding badge above re-checks it and is the one to trust. */}
          {submit.kind === 'saved' && (
            <span className="mono block truncate text-safe" title={submit.tx}>
              Policy written. tx {submit.tx}
            </span>
          )}
          {submit.kind === 'failed' && (
            <span className="mono block text-alert">
              Not set — nothing was written. {submit.message}
            </span>
          )}
          {submit.kind === 'idle' && Object.keys(errors).length > 0 && (
            <span className="mono text-alert">Fix the errors above before submitting.</span>
          )}
        </div>

        <button
          type="submit"
          disabled={pending}
          className="mono shrink-0 rounded-sm border border-accent/50 bg-accent/10 px-3 py-1.5 text-xs text-accent transition-colors hover:bg-accent/20 focus:border-accent focus:outline-none disabled:cursor-default disabled:opacity-50"
        >
          {pending ? 'Writing…' : submit.kind === 'saved' ? 'Update Policy' : 'Set Policy'}
        </button>
      </div>

      <p className="eyebrow mt-3 truncate" title={address}>
        target {address}
      </p>
    </form>
  );
}
