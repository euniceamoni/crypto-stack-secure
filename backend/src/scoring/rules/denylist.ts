import type { Rule } from '../types.js';

const SCORE = 100;

/** Denylist: counterparty is on the maintained denylist. Maximum severity. */
export const denylistRule: Rule = {
  name: 'denylist',
  evaluate(ctx) {
    if (!ctx.isDenylisted) return null;
    return {
      rule: this.name,
      score: SCORE,
      detail: `counterparty ${ctx.tx.counterparty} is denylisted`,
    };
  },
};
