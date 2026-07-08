import { describe, expect, test, vi } from 'vitest';
import { TransactionPipeline } from './pipeline.js';
import { RiskEngine } from '../scoring/engine.js';
import type { Rule, RuleContext } from '../scoring/types.js';
import type { ObservedTransaction } from '../types.js';

const ALICE = 'GDOZTGU25B6RPIEN7E36SI6FTOIF77TS5OY7J7FSYKMOMBNORGV72KJL';

function tx(): ObservedTransaction {
  return {
    txHash: 'hash-1',
    opId: 'op-1',
    account: ALICE,
    counterparty: 'GBOB',
    direction: 'out',
    asset: 'native',
    amount: '100.0000000',
    memo: null,
    ledger: 1,
    occurredAt: new Date(),
  };
}

const scoringRule = (score: number): Rule => ({
  name: 'fixed',
  evaluate: () => ({ rule: 'fixed', score, detail: 'test' }),
});

function makeDeps(score: number) {
  const flags = { create: vi.fn().mockResolvedValue({ id: 7, tier: 'high' }) };
  const audit = { record: vi.fn().mockResolvedValue(undefined) };
  const notifier = { notify: vi.fn().mockResolvedValue(undefined) };
  const contextBuilder = {
    build: vi.fn().mockResolvedValue({} as RuleContext),
  };
  const pipeline = new TransactionPipeline({
    contextBuilder: contextBuilder as never,
    engine: new RiskEngine([scoringRule(score)]),
    flags: flags as never,
    audit: audit as never,
    notifier,
  });
  return { pipeline, flags, audit, notifier };
}

describe('TransactionPipeline', () => {
  test('low tier: audit trail only, no flag, no alert', async () => {
    const { pipeline, flags, audit, notifier } = makeDeps(10);

    await pipeline.process(tx());

    expect(flags.create).not.toHaveBeenCalled();
    expect(notifier.notify).not.toHaveBeenCalled();
    expect(audit.record).toHaveBeenCalledWith(
      'pipeline',
      'tx_scored',
      ALICE,
      expect.objectContaining({ tier: 'low' }),
    );
  });

  test('medium tier: creates flag and alerts, no enforcement request', async () => {
    const { pipeline, flags, notifier } = makeDeps(50);

    await pipeline.process(tx());

    expect(flags.create).toHaveBeenCalledWith(
      ALICE,
      'hash-1',
      expect.objectContaining({ tier: 'medium' }),
    );
    expect(notifier.notify).toHaveBeenCalledWith(
      expect.objectContaining({ tier: 'medium', account: ALICE }),
    );
  });

  test('high tier: creates pending review flag and alerts — never auto-freezes', async () => {
    const { pipeline, flags, notifier, audit } = makeDeps(90);

    await pipeline.process(tx());

    expect(flags.create).toHaveBeenCalledWith(
      ALICE,
      'hash-1',
      expect.objectContaining({ tier: 'high' }),
    );
    expect(notifier.notify).toHaveBeenCalled();
    // the pipeline records the pending review, not a freeze
    const actions = audit.record.mock.calls.map((c) => c[1]);
    expect(actions).toContain('flag_created');
    expect(actions).not.toContain('account_frozen');
  });

  test('notifier failure does not break ingestion', async () => {
    const { pipeline, notifier, flags } = makeDeps(90);
    notifier.notify.mockRejectedValue(new Error('webhook down'));

    await expect(pipeline.process(tx())).resolves.toBeUndefined();
    expect(flags.create).toHaveBeenCalled();
  });
});
