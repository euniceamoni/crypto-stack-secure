import { describe, expect, test } from 'vitest';
import { RiskEngine, DEFAULT_RULES } from './engine.js';
import type { Rule, RuleContext } from './types.js';

function ctx(overrides: Partial<RuleContext> = {}): RuleContext {
  return {
    tx: {
      txHash: 'h',
      opId: 'op',
      account: 'GALICE',
      counterparty: 'GBOB',
      direction: 'out',
      asset: 'native',
      amount: '100.0000000',
      memo: null,
      ledger: 1,
      occurredAt: new Date(),
    },
    stats: { count: 20, avg: '100', p95: '150' },
    isNewCounterparty: false,
    txCountInWindow: 1,
    nearThresholdCount: 0,
    isDenylisted: false,
    policyMaxAmount: '1000.0000000',
    ...overrides,
  };
}

const fixedRule = (name: string, score: number | null): Rule => ({
  name,
  evaluate: () => (score === null ? null : { rule: name, score, detail: 'test' }),
});

describe('RiskEngine', () => {
  test('clean transaction scores low with no signals', () => {
    const engine = new RiskEngine(DEFAULT_RULES);

    const assessment = engine.assess(ctx());

    expect(assessment.score).toBe(0);
    expect(assessment.tier).toBe('low');
    expect(assessment.signals).toHaveLength(0);
  });

  test('sums signal contributions and caps at 100', () => {
    const engine = new RiskEngine([fixedRule('a', 60), fixedRule('b', 70)]);

    const assessment = engine.assess(ctx());

    expect(assessment.score).toBe(100);
    expect(assessment.signals).toHaveLength(2);
  });

  test('maps scores to tiers at the configured boundaries', () => {
    expect(new RiskEngine([fixedRule('a', 39)]).assess(ctx()).tier).toBe('low');
    expect(new RiskEngine([fixedRule('a', 40)]).assess(ctx()).tier).toBe('medium');
    expect(new RiskEngine([fixedRule('a', 69)]).assess(ctx()).tier).toBe('medium');
    expect(new RiskEngine([fixedRule('a', 70)]).assess(ctx()).tier).toBe('high');
  });

  test('a failing rule is skipped, not fatal', () => {
    const broken: Rule = {
      name: 'broken',
      evaluate: () => {
        throw new Error('rule bug');
      },
    };
    const engine = new RiskEngine([broken, fixedRule('ok', 20)]);

    const assessment = engine.assess(ctx());

    expect(assessment.score).toBe(20);
    expect(assessment.signals).toHaveLength(1);
  });

  test('denylisted counterparty alone reaches high tier with default rules', () => {
    const engine = new RiskEngine(DEFAULT_RULES);

    const assessment = engine.assess(ctx({ isDenylisted: true }));

    expect(assessment.tier).toBe('high');
  });

  test('accepts custom rules alongside defaults (pluggable)', () => {
    const custom: Rule = {
      name: 'memo_keyword',
      evaluate: (c) => (c.tx.memo === 'ransom' ? { rule: 'memo_keyword', score: 50, detail: '' } : null),
    };
    const engine = new RiskEngine([...DEFAULT_RULES, custom]);

    const assessment = engine.assess(
      ctx({ tx: { ...ctx().tx, memo: 'ransom' } }),
    );

    expect(assessment.signals.some((s) => s.rule === 'memo_keyword')).toBe(true);
  });
});
