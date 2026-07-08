import type { Rule } from '../types.js';

export const VELOCITY_WINDOW_SECONDS = 300;
const THRESHOLD = 10;
const BASE_SCORE = 25;
const MAX_SCORE = 40;

/** Velocity: too many transactions in a short rolling window. */
export const velocityRule: Rule = {
  name: 'velocity',
  evaluate(ctx) {
    if (ctx.txCountInWindow < THRESHOLD) return null;
    const score = Math.min(MAX_SCORE, BASE_SCORE + (ctx.txCountInWindow - THRESHOLD) * 2);
    return {
      rule: this.name,
      score,
      detail: `${ctx.txCountInWindow} transactions in ${VELOCITY_WINDOW_SECONDS}s window (threshold ${THRESHOLD})`,
    };
  },
};
