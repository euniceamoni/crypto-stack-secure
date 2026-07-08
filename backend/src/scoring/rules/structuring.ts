import type { Rule } from '../types.js';

export const STRUCTURING_WINDOW_SECONDS = 3600;
/** "Just under" means within this fraction below the policy threshold. */
export const STRUCTURING_MARGIN_RATIO = 0.1;
const MIN_OCCURRENCES = 3;
const SCORE = 40;

/**
 * Structuring: repeated transactions sitting just below the account's
 * policy threshold — the classic pattern for evading a per-tx limit.
 */
export const structuringRule: Rule = {
  name: 'structuring',
  evaluate(ctx) {
    if (ctx.policyMaxAmount === null) return null;
    if (ctx.nearThresholdCount < MIN_OCCURRENCES) return null;
    return {
      rule: this.name,
      score: SCORE,
      detail:
        `${ctx.nearThresholdCount} transactions within ` +
        `${STRUCTURING_MARGIN_RATIO * 100}% below the ${ctx.policyMaxAmount} policy limit ` +
        `in ${STRUCTURING_WINDOW_SECONDS}s`,
    };
  },
};
