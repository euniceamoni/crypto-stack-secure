import type { Rule } from '../types.js';

/** History must be at least this deep before size judgments are meaningful. */
const MIN_HISTORY = 5;
/** Fire when the amount exceeds this multiple of the historical p95. */
const P95_MULTIPLE = 3;
const BASE_SCORE = 25;
const MAX_SCORE = 40;

/**
 * Size anomaly: transaction amount is far outside the account's
 * historical distribution. Scales with severity, capped.
 */
export const sizeAnomalyRule: Rule = {
  name: 'size_anomaly',
  evaluate(ctx) {
    if (ctx.stats.count < MIN_HISTORY || ctx.stats.p95 === null) return null;
    const amount = Number(ctx.tx.amount);
    const p95 = Number(ctx.stats.p95);
    if (p95 <= 0 || amount < p95 * P95_MULTIPLE) return null;

    const ratio = amount / p95;
    // +5 per additional 3x beyond the trigger point.
    const score = Math.min(MAX_SCORE, BASE_SCORE + Math.floor(ratio / P95_MULTIPLE - 1) * 5);
    return {
      rule: this.name,
      score,
      detail: `amount ${ctx.tx.amount} is ${ratio.toFixed(1)}x the account p95 (${ctx.stats.p95})`,
    };
  },
};
