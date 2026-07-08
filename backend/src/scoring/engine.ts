import type { RiskAssessment, RiskTier } from '../types.js';
import type { Rule, RuleContext } from './types.js';
import { sizeAnomalyRule } from './rules/sizeAnomaly.js';
import { newCounterpartyRule } from './rules/newCounterparty.js';
import { velocityRule } from './rules/velocity.js';
import { structuringRule } from './rules/structuring.js';
import { denylistRule } from './rules/denylist.js';

export const DEFAULT_RULES: readonly Rule[] = [
  sizeAnomalyRule,
  newCounterpartyRule,
  velocityRule,
  structuringRule,
  denylistRule,
];

export interface TierThresholds {
  medium: number;
  high: number;
}

export const DEFAULT_THRESHOLDS: TierThresholds = { medium: 40, high: 70 };

const MAX_SCORE = 100;

/**
 * Combines pluggable rule signals into a capped score and tier.
 * Rules are isolated: one broken heuristic degrades detection quality
 * but never crashes the ingestion pipeline.
 */
export class RiskEngine {
  constructor(
    private readonly rules: readonly Rule[],
    private readonly thresholds: TierThresholds = DEFAULT_THRESHOLDS,
  ) {}

  assess(ctx: RuleContext): RiskAssessment {
    const signals = [];
    for (const rule of this.rules) {
      try {
        const signal = rule.evaluate(ctx);
        if (signal) signals.push(signal);
      } catch (err) {
        console.error(`scoring: rule ${rule.name} failed:`, err);
      }
    }
    const score = Math.min(
      MAX_SCORE,
      signals.reduce((sum, s) => sum + s.score, 0),
    );
    return { score, tier: this.tierFor(score), signals };
  }

  private tierFor(score: number): RiskTier {
    if (score >= this.thresholds.high) return 'high';
    if (score >= this.thresholds.medium) return 'medium';
    return 'low';
  }
}
