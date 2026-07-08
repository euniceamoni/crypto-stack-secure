import type { ObservedTransaction, RiskSignal } from '../types.js';
import type { AmountStats } from '../db/repositories/transactions.js';

/**
 * Everything a rule may consult, pre-gathered so rules stay pure and
 * synchronous — new heuristics never touch the database directly.
 */
export interface RuleContext {
  tx: ObservedTransaction;
  /** Historical amount statistics for the account (excluding this tx). */
  stats: AmountStats;
  /** Counterparty never seen for this account before this tx. */
  isNewCounterparty: boolean;
  /** Transactions in the trailing velocity window, including this tx. */
  txCountInWindow: number;
  /** Just-under-threshold transactions in the structuring window, including this tx. */
  nearThresholdCount: number;
  /** Counterparty appears on the maintained denylist. */
  isDenylisted: boolean;
  /** On-chain policy max amount for the account, if a policy is mirrored. */
  policyMaxAmount: string | null;
}

/** A pluggable scoring heuristic. Return null when the rule has nothing to say. */
export interface Rule {
  name: string;
  evaluate(ctx: RuleContext): RiskSignal | null;
}
