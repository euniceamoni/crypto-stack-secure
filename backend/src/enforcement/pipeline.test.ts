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

function makeDeps(score: number, automationLevel: 'manual' | 'notify' = 'manual') {
  const flags = { create: vi.fn().mockResolvedValue({ id: 7, tier: 'high' }) };
  const audit = { record: vi.fn().mockResolvedValue(undefined) };
  const notifier = { notify: vi.fn().mockResolvedValue(undefined) };
  const accounts = {
    get: vi.fn().mockResolvedValue({ address: ALICE, automationLevel }),
  };
  const enforcement = { autoFreeze: vi.fn().mockResolvedValue('auto-tx-hash') };
  const contextBuilder = {
    build: vi.fn().mockResolvedValue({} as RuleContext),
  };
  const pipeline = new TransactionPipeline({
    contextBuilder: contextBuilder as never,
    engine: new RiskEngine([scoringRule(score)]),
    flags: flags as never,
    audit: audit as never,
    accounts: accounts as never,
    enforcement,
    notifier,
  });
  return { pipeline, flags, audit, notifier, accounts, enforcement };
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

  test('high tier on a manual account: pending flag, never auto-freezes', async () => {
    const { pipeline, flags, notifier, enforcement, audit } = makeDeps(90, 'manual');

    await pipeline.process(tx());

    expect(flags.create).toHaveBeenCalledWith(
      ALICE,
      'hash-1',
      expect.objectContaining({ tier: 'high' }),
    );
    expect(enforcement.autoFreeze).not.toHaveBeenCalled();
    expect(notifier.notify).toHaveBeenCalled();
    const actions = audit.record.mock.calls.map((c) => c[1]);
    expect(actions).toContain('flag_created');
    expect(actions).not.toContain('auto_freeze');
  });

  test('high tier below confidence on a notify account: still human review', async () => {
    const { pipeline, flags, enforcement } = makeDeps(80, 'notify');

    await pipeline.process(tx());

    expect(flags.create).toHaveBeenCalled();
    expect(enforcement.autoFreeze).not.toHaveBeenCalled();
  });

  test('high tier at/above confidence on a notify account: auto-freeze + notify', async () => {
    const { pipeline, enforcement, notifier, audit } = makeDeps(100, 'notify');

    await pipeline.process(tx());

    expect(enforcement.autoFreeze).toHaveBeenCalledWith(
      ALICE,
      expect.stringContaining('auto'),
      expect.objectContaining({ tier: 'high' }),
    );
    expect(notifier.notify).toHaveBeenCalled();
    const actions = audit.record.mock.calls.map((c) => c[1]);
    expect(actions).toContain('auto_freeze');
  });

  test('auto-freeze failure falls back to a pending human review', async () => {
    const { pipeline, enforcement, flags, audit } = makeDeps(100, 'notify');
    enforcement.autoFreeze.mockRejectedValue(new Error('rpc down'));

    await pipeline.process(tx());

    expect(flags.create).toHaveBeenCalled();
    const actions = audit.record.mock.calls.map((c) => c[1]);
    expect(actions).toContain('auto_freeze_failed');
  });

  test('notifier failure does not break ingestion', async () => {
    const { pipeline, notifier, flags } = makeDeps(90);
    notifier.notify.mockRejectedValue(new Error('webhook down'));

    await expect(pipeline.process(tx())).resolves.toBeUndefined();
    expect(flags.create).toHaveBeenCalled();
  });
});
