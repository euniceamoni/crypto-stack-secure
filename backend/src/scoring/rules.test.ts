import { describe, expect, test } from 'vitest';
import { sizeAnomalyRule } from './rules/sizeAnomaly.js';
import { newCounterpartyRule } from './rules/newCounterparty.js';
import { velocityRule } from './rules/velocity.js';
import { structuringRule } from './rules/structuring.js';
import { denylistRule } from './rules/denylist.js';
import type { RuleContext } from './types.js';
import type { ObservedTransaction } from '../types.js';

function tx(amount: string): ObservedTransaction {
  return {
    txHash: 'h',
    opId: 'op',
    account: 'GALICE',
    counterparty: 'GBOB',
    direction: 'out',
    asset: 'native',
    amount,
    memo: null,
    ledger: 1,
    occurredAt: new Date('2026-07-08T10:00:00Z'),
  };
}

function ctx(overrides: Partial<RuleContext> = {}): RuleContext {
  return {
    tx: tx('100.0000000'),
    stats: { count: 20, avg: '100', p95: '150' },
    isNewCounterparty: false,
    txCountInWindow: 1,
    nearThresholdCount: 0,
    isDenylisted: false,
    policyMaxAmount: '1000.0000000',
    ...overrides,
  };
}

describe('sizeAnomalyRule', () => {
  test('fires when amount far exceeds historical p95', () => {
    const signal = sizeAnomalyRule.evaluate(ctx({ tx: tx('1500.0000000') }));

    expect(signal).not.toBeNull();
    expect(signal?.rule).toBe('size_anomaly');
    expect(signal?.score).toBeGreaterThanOrEqual(25);
  });

  test('silent for amounts within historical range', () => {
    expect(sizeAnomalyRule.evaluate(ctx({ tx: tx('120.0000000') }))).toBeNull();
  });

  test('silent when history is too thin to judge', () => {
    const thin = ctx({ tx: tx('1500.0000000'), stats: { count: 2, avg: '100', p95: '150' } });
    expect(sizeAnomalyRule.evaluate(thin)).toBeNull();
  });

  test('scales score with severity but caps it', () => {
    const big = sizeAnomalyRule.evaluate(ctx({ tx: tx('1500.0000000') }));
    const huge = sizeAnomalyRule.evaluate(ctx({ tx: tx('150000.0000000') }));

    expect(huge!.score).toBeGreaterThanOrEqual(big!.score);
    expect(huge!.score).toBeLessThanOrEqual(40);
  });
});

describe('newCounterpartyRule', () => {
  test('fires for a never-seen counterparty', () => {
    const signal = newCounterpartyRule.evaluate(ctx({ isNewCounterparty: true }));

    expect(signal?.rule).toBe('new_counterparty');
    expect(signal?.score).toBe(15);
  });

  test('silent for known counterparties', () => {
    expect(newCounterpartyRule.evaluate(ctx())).toBeNull();
  });
});

describe('velocityRule', () => {
  test('fires when short-window transaction count exceeds threshold', () => {
    const signal = velocityRule.evaluate(ctx({ txCountInWindow: 12 }));

    expect(signal?.rule).toBe('velocity');
    expect(signal?.score).toBeGreaterThanOrEqual(25);
  });

  test('silent under the threshold', () => {
    expect(velocityRule.evaluate(ctx({ txCountInWindow: 9 }))).toBeNull();
  });
});

describe('structuringRule', () => {
  test('fires on repeated just-under-threshold transactions', () => {
    const signal = structuringRule.evaluate(ctx({ nearThresholdCount: 3 }));

    expect(signal?.rule).toBe('structuring');
    expect(signal?.score).toBeGreaterThanOrEqual(30);
  });

  test('silent for fewer than three near-threshold txs', () => {
    expect(structuringRule.evaluate(ctx({ nearThresholdCount: 2 }))).toBeNull();
  });

  test('silent when the account has no policy threshold to structure under', () => {
    expect(
      structuringRule.evaluate(ctx({ nearThresholdCount: 5, policyMaxAmount: null })),
    ).toBeNull();
  });
});

describe('denylistRule', () => {
  test('fires at maximum severity for denylisted counterparties', () => {
    const signal = denylistRule.evaluate(ctx({ isDenylisted: true }));

    expect(signal?.rule).toBe('denylist');
    expect(signal?.score).toBe(100);
  });

  test('silent for clean counterparties', () => {
    expect(denylistRule.evaluate(ctx())).toBeNull();
  });
});
