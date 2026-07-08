import type { Rule } from '../types.js';

const SCORE = 15;

/** New counterparty: this account has never transacted with the other side. */
export const newCounterpartyRule: Rule = {
  name: 'new_counterparty',
  evaluate(ctx) {
    if (!ctx.isNewCounterparty) return null;
    return {
      rule: this.name,
      score: SCORE,
      detail: `first transaction between ${ctx.tx.account} and ${ctx.tx.counterparty}`,
    };
  },
};
