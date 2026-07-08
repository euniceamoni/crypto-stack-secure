import type { ContextBuilder } from '../scoring/contextBuilder.js';
import type { RiskEngine } from '../scoring/engine.js';
import type { FlagsRepo } from '../db/repositories/flags.js';
import type { AccountsRepo } from '../db/repositories/accounts.js';
import type { AuditRepo } from '../db/repositories/audit.js';
import type { ObservedTransaction, RiskAssessment } from '../types.js';
import type { Notifier } from './notifier.js';
import { decideAutomation } from './automationGate.js';

/** On-chain freeze executed by the pipeline for auto-enforced accounts. */
export interface AutoEnforcer {
  autoFreeze(account: string, reason: string, assessment: RiskAssessment): Promise<string>;
}

export interface TransactionPipelineDeps {
  contextBuilder: ContextBuilder;
  engine: RiskEngine;
  flags: FlagsRepo;
  accounts: AccountsRepo;
  audit: AuditRepo;
  enforcement: AutoEnforcer;
  notifier: Notifier;
}

/**
 * Scores each ingested transaction and routes it by tier and the account's
 * automation level:
 *
 * - low             → audit record only
 * - medium          → pending flag + alert (no enforcement)
 * - high (manual)   → pending flag + alert; a human approves any freeze
 * - high (notify)   → below the confidence bar, same as manual; at/above it,
 *                     auto-freeze AND alert. Automation removes the wait,
 *                     never the notification or the audit trail.
 *
 * Auto-freeze failures fall back to a pending human review so a transient
 * RPC error never silently drops an enforcement decision.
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

    const account = await this.deps.accounts.get(tx.account);
    const level = account?.automationLevel ?? 'manual';
    const decision = decideAutomation(level, assessment);
    if (decision === 'none') return;

    if (decision === 'auto-freeze') {
      const enforced = await this.tryAutoFreeze(tx, assessment);
      if (enforced) {
        await this.alert(tx, assessment, null);
        return;
      }
      // fall through to human review on failure
    }

    const flag = await this.deps.flags.create(tx.account, tx.txHash, assessment);
    await this.deps.audit.record('pipeline', 'flag_created', tx.account, {
      flagId: flag.id,
      tier: assessment.tier,
      score: assessment.score,
    });
    await this.alert(tx, assessment, flag.id);
  }

  private async tryAutoFreeze(
    tx: ObservedTransaction,
    assessment: RiskAssessment,
  ): Promise<boolean> {
    const reason =
      `guardian auto-freeze (score ${assessment.score}): ` +
      assessment.signals.map((s) => s.rule).join(', ');
    try {
      const onChainTx = await this.deps.enforcement.autoFreeze(tx.account, reason, assessment);
      await this.deps.audit.record('pipeline', 'auto_freeze', tx.account, {
        onChainTx,
        score: assessment.score,
        reason,
      });
      return true;
    } catch (err) {
      await this.deps.audit.record('pipeline', 'auto_freeze_failed', tx.account, {
        error: (err as Error).message,
      });
      return false;
    }
  }

  private async alert(
    tx: ObservedTransaction,
    assessment: RiskAssessment,
    flagId: number | null,
  ): Promise<void> {
    try {
      await this.deps.notifier.notify({
        account: tx.account,
        txHash: tx.txHash,
        tier: assessment.tier,
        score: assessment.score,
        signals: assessment.signals,
        flagId,
      });
    } catch (err) {
      console.error(`pipeline: alert delivery failed: ${(err as Error).message}`);
    }
  }
}
