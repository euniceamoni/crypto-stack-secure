import type { ContextBuilder } from '../scoring/contextBuilder.js';
import type { RiskEngine } from '../scoring/engine.js';
import type { FlagsRepo } from '../db/repositories/flags.js';
import type { AuditRepo } from '../db/repositories/audit.js';
import type { ObservedTransaction } from '../types.js';
import type { Notifier } from './notifier.js';

export interface TransactionPipelineDeps {
  contextBuilder: ContextBuilder;
  engine: RiskEngine;
  flags: FlagsRepo;
  audit: AuditRepo;
  notifier: Notifier;
}

/**
 * Scores each ingested transaction and routes it by tier:
 *
 * - low    → audit record only
 * - medium → pending flag + alert (no enforcement)
 * - high   → pending flag + alert; a human approves enforcement in the
 *            dashboard. This pipeline never freezes anything on its own.
 */
export class TransactionPipeline {
  constructor(private readonly deps: TransactionPipelineDeps) {}

  async process(tx: ObservedTransaction): Promise<void> {
    const ctx = await this.deps.contextBuilder.build(tx);
    const assessment = this.deps.engine.assess(ctx);

    await this.deps.audit.record('pipeline', 'tx_scored', tx.account, {
      txHash: tx.txHash,
      opId: tx.opId,
      score: assessment.score,
      tier: assessment.tier,
      signals: assessment.signals,
    });

    if (assessment.tier === 'low') return;

    const flag = await this.deps.flags.create(tx.account, tx.txHash, assessment);
    await this.deps.audit.record('pipeline', 'flag_created', tx.account, {
      flagId: flag.id,
      tier: assessment.tier,
      score: assessment.score,
    });

    try {
      await this.deps.notifier.notify({
        account: tx.account,
        txHash: tx.txHash,
        tier: assessment.tier,
        score: assessment.score,
        signals: assessment.signals,
        flagId: flag.id,
      });
    } catch (err) {
      // Alert delivery is best-effort; the flag is already queued for review.
      console.error(`pipeline: alert delivery failed: ${(err as Error).message}`);
    }
  }
}
