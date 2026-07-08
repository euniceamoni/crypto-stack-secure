import type { FlagsRepo } from '../db/repositories/flags.js';
import type { AuditRepo } from '../db/repositories/audit.js';
import type { Flag } from '../types.js';

/** The single enforcement method the review flow needs from the contract client. */
export interface FreezeContract {
  flagAndFreeze(account: string, reason: string): Promise<string>;
}

export interface ReviewServiceDeps {
  flags: FlagsRepo;
  audit: AuditRepo;
  contract: FreezeContract;
}

export interface ApprovalResult {
  flag: Flag;
  onChainTx: string;
}

/**
 * Human review actions. Approval is the ONLY path to an on-chain freeze:
 * the flag is atomically resolved first (blocking concurrent reviewers),
 * then the freeze is submitted; on submission failure the flag reopens.
 */
export class ReviewService {
  constructor(private readonly deps: ReviewServiceDeps) {}

  async approve(
    flagId: number,
    reviewer: string,
    note: string | null,
  ): Promise<ApprovalResult | null> {
    const flag = await this.deps.flags.resolve(flagId, 'approved', reviewer, note);
    if (!flag) return null;

    const reason = this.freezeReason(flag);
    try {
      const onChainTx = await this.deps.contract.flagAndFreeze(flag.account, reason);
      await this.deps.audit.record(reviewer, 'freeze_approved', flag.account, {
        flagId,
        onChainTx,
        reason,
        note,
      });
      return { flag, onChainTx };
    } catch (err) {
      await this.deps.flags.reopen(flagId);
      await this.deps.audit.record(reviewer, 'enforcement_failed', flag.account, {
        flagId,
        error: (err as Error).message,
      });
      throw err;
    }
  }

  async dismiss(flagId: number, reviewer: string, note: string | null): Promise<Flag | null> {
    const flag = await this.deps.flags.resolve(flagId, 'dismissed', reviewer, note);
    if (!flag) return null;
    await this.deps.audit.record(reviewer, 'flag_dismissed', flag.account, { flagId, note });
    return flag;
  }

  private freezeReason(flag: Flag): string {
    const rules = flag.reasons.map((signal) => signal.rule).join(', ');
    return `guardian flag #${flag.id} (score ${flag.score}): ${rules}`;
  }
}
