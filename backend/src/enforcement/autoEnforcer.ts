import type { RiskAssessment } from '../types.js';
import type { AuditRepo } from '../db/repositories/audit.js';
import type { AutoEnforcer } from './pipeline.js';
import type { FreezeContract } from './reviewService.js';

/**
 * Adapts the Guardian contract client to the pipeline's AutoEnforcer seam.
 * Kept behind the interface so automation logic never depends on the
 * concrete contract transport, and so it can be swapped/disabled per env.
 */
export class ContractAutoEnforcer implements AutoEnforcer {
  constructor(
    private readonly contract: FreezeContract,
    private readonly audit: AuditRepo,
  ) {}

  async autoFreeze(
    account: string,
    reason: string,
    assessment: RiskAssessment,
  ): Promise<string> {
    const onChainTx = await this.contract.flagAndFreeze(account, reason);
    await this.audit.record('automation', 'freeze_submitted', account, {
      onChainTx,
      score: assessment.score,
      tier: assessment.tier,
    });
    return onChainTx;
  }
}
