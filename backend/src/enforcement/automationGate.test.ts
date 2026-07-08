import { describe, expect, test } from 'vitest';
import { decideAutomation, AUTO_FREEZE_CONFIDENCE } from './automationGate.js';
import type { RiskAssessment } from '../types.js';

function assessment(score: number): RiskAssessment {
  const tier = score >= 70 ? 'high' : score >= 40 ? 'medium' : 'low';
  return { score, tier, signals: [] };
}

describe('decideAutomation', () => {
  test('manual accounts always require human review, even at max score', () => {
    const decision = decideAutomation('manual', assessment(100));
    expect(decision).toBe('review');
  });

  test('notify accounts still require review for medium tier', () => {
    const decision = decideAutomation('notify', assessment(50));
    expect(decision).toBe('review');
  });

  test('notify accounts auto-enforce only at or above the confidence threshold', () => {
    expect(decideAutomation('notify', assessment(AUTO_FREEZE_CONFIDENCE))).toBe('auto-freeze');
    expect(decideAutomation('notify', assessment(AUTO_FREEZE_CONFIDENCE - 1))).toBe('review');
  });

  test('the auto-freeze threshold is conservative (>= 90)', () => {
    // A false freeze of legitimate funds is the worst-case failure; the
    // bar for acting without a human must stay high.
    expect(AUTO_FREEZE_CONFIDENCE).toBeGreaterThanOrEqual(90);
  });

  test('low tier never enforces regardless of automation level', () => {
    expect(decideAutomation('notify', assessment(10))).toBe('none');
    expect(decideAutomation('manual', assessment(10))).toBe('none');
  });
});
