import type pg from 'pg';
import type { AccountStatus } from '../../types.js';

export interface PolicyStateRow {
  account: string;
  maxTxAmount: string | null;
  allowlistMode: boolean;
  allowedCounterparties: string[];
  approvers: string[];
  unfreezeThreshold: number | null;
  status: AccountStatus;
  syncedAt: Date | null;
}

interface DbRow {
  account: string;
  max_tx_amount: string | null;
  allowlist_mode: boolean;
  allowed_counterparties: string[];
  approvers: string[];
  unfreeze_threshold: number | null;
  status: AccountStatus;
  synced_at: Date | null;
}

function toState(row: DbRow): PolicyStateRow {
  return {
    account: row.account,
    maxTxAmount: row.max_tx_amount,
    allowlistMode: row.allowlist_mode,
    allowedCounterparties: row.allowed_counterparties,
    approvers: row.approvers,
    unfreezeThreshold: row.unfreeze_threshold,
    status: row.status,
    syncedAt: row.synced_at,
  };
}

/** Mirror of on-chain Guardian policy + status. The chain is authoritative. */
export class PolicyStateRepo {
  constructor(private readonly pool: pg.Pool) {}

  async get(account: string): Promise<PolicyStateRow | null> {
    const { rows } = await this.pool.query<DbRow>(
      'SELECT * FROM policy_state WHERE account = $1',
      [account],
    );
    return rows[0] ? toState(rows[0]) : null;
  }

  async setStatus(account: string, status: AccountStatus): Promise<void> {
    await this.pool.query(
      `INSERT INTO policy_state (account, status, synced_at) VALUES ($1, $2, now())
       ON CONFLICT (account) DO UPDATE SET status = EXCLUDED.status, synced_at = now()`,
      [account, status],
    );
  }

  async upsertPolicy(
    account: string,
    policy: {
      maxTxAmount: string;
      allowlistMode: boolean;
      allowedCounterparties: string[];
      approvers: string[];
      unfreezeThreshold: number;
    },
  ): Promise<void> {
    await this.pool.query(
      `INSERT INTO policy_state
         (account, max_tx_amount, allowlist_mode, allowed_counterparties, approvers, unfreeze_threshold, synced_at)
       VALUES ($1, $2, $3, $4, $5, $6, now())
       ON CONFLICT (account) DO UPDATE SET
         max_tx_amount = EXCLUDED.max_tx_amount,
         allowlist_mode = EXCLUDED.allowlist_mode,
         allowed_counterparties = EXCLUDED.allowed_counterparties,
         approvers = EXCLUDED.approvers,
         unfreeze_threshold = EXCLUDED.unfreeze_threshold,
         synced_at = now()`,
      [
        account,
        policy.maxTxAmount,
        policy.allowlistMode,
        JSON.stringify(policy.allowedCounterparties),
        JSON.stringify(policy.approvers),
        policy.unfreezeThreshold,
      ],
    );
  }

  /** Touch synced_at (and ensure the row exists) after a policy_set event. */
  async markSynced(account: string): Promise<void> {
    await this.pool.query(
      `INSERT INTO policy_state (account, synced_at) VALUES ($1, now())
       ON CONFLICT (account) DO UPDATE SET synced_at = now()`,
      [account],
    );
  }
}
