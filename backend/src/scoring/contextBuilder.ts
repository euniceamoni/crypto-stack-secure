import type { TransactionsRepo } from '../db/repositories/transactions.js';
import type { DenylistRepo } from '../db/repositories/denylist.js';
import type { PolicyStateRepo } from '../db/repositories/policyState.js';
import type { ObservedTransaction } from '../types.js';
import type { RuleContext } from './types.js';
import { VELOCITY_WINDOW_SECONDS } from './rules/velocity.js';
import {
  STRUCTURING_MARGIN_RATIO,
  STRUCTURING_WINDOW_SECONDS,
} from './rules/structuring.js';

export interface ContextBuilderDeps {
  transactions: TransactionsRepo;
  denylist: DenylistRepo;
  policyState: PolicyStateRepo;
}

/**
 * Gathers everything the rules need for one transaction. All queries
 * exclude the transaction's own op id, so the result is identical
 * whether the tx has been persisted yet or not; the tx itself is then
 * counted once into the window totals.
 */
export class ContextBuilder {
  constructor(private readonly deps: ContextBuilderDeps) {}

  async build(tx: ObservedTransaction): Promise<RuleContext> {
    const { transactions, denylist, policyState } = this.deps;

    const policy = await policyState.get(tx.account);
    const policyMaxAmount = policy?.maxTxAmount ?? null;

    const [stats, seen, inWindow, nearThreshold, denylisted] = await Promise.all([
      transactions.amountStats(tx.account, tx.opId),
      transactions.hasSeenCounterparty(tx.account, tx.counterparty, tx.opId),
      transactions.countInWindow(tx.account, tx.occurredAt, VELOCITY_WINDOW_SECONDS, tx.opId),
      policyMaxAmount === null
        ? Promise.resolve(0)
        : transactions.countNearThreshold(
            tx.account,
            tx.occurredAt,
            STRUCTURING_WINDOW_SECONDS,
            policyMaxAmount,
            STRUCTURING_MARGIN_RATIO,
            tx.opId,
          ),
      denylist.contains(tx.counterparty),
    ]);

    const isNearThreshold =
      policyMaxAmount !== null &&
      Number(tx.amount) >= Number(policyMaxAmount) * (1 - STRUCTURING_MARGIN_RATIO) &&
      Number(tx.amount) < Number(policyMaxAmount);

    return {
      tx,
      stats,
      isNewCounterparty: !seen,
      txCountInWindow: inWindow + 1,
      nearThresholdCount: nearThreshold + (isNearThreshold ? 1 : 0),
      isDenylisted: denylisted,
      policyMaxAmount,
    };
  }
}
