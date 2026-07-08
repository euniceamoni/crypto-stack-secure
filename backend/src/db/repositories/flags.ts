import type pg from 'pg';
import type { Flag, FlagStatus, RiskAssessment } from '../../types.js';

interface FlagRow {
  id: string;
  account: string;
  tx_hash: string | null;
  score: string;
  tier: 'low' | 'medium' | 'high';
  reasons: Flag['reasons'];
  status: FlagStatus;
  created_at: Date;
  resolved_at: Date | null;
  resolved_by: string | null;
  resolution_note: string | null;
}

function toFlag(row: FlagRow): Flag {
  return {
    id: Number(row.id),
    account: row.account,
    txHash: row.tx_hash,
    score: Number(row.score),
    tier: row.tier,
    reasons: row.reasons,
    status: row.status,
    createdAt: row.created_at,
    resolvedAt: row.resolved_at,
    resolvedBy: row.resolved_by,
    resolutionNote: row.resolution_note,
  };
}

export class FlagsRepo {
  constructor(private readonly pool: pg.Pool) {}

  async create(
    account: string,
    txHash: string | null,
    assessment: Pick<RiskAssessment, 'score' | 'tier' | 'signals'>,
  ): Promise<Flag> {
    const { rows } = await this.pool.query<FlagRow>(
      `INSERT INTO flags (account, tx_hash, score, tier, reasons)
       VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [account, txHash, assessment.score, assessment.tier, JSON.stringify(assessment.signals)],
    );
    // RETURNING * on a successful INSERT always yields one row.
    return toFlag(rows[0]!);
  }

  async get(id: number): Promise<Flag | null> {
    const { rows } = await this.pool.query<FlagRow>('SELECT * FROM flags WHERE id = $1', [id]);
    return rows[0] ? toFlag(rows[0]) : null;
  }

  async listByStatus(status: FlagStatus, limit = 100): Promise<Flag[]> {
    const { rows } = await this.pool.query<FlagRow>(
      'SELECT * FROM flags WHERE status = $1 ORDER BY created_at DESC LIMIT $2',
      [status, limit],
    );
    return rows.map(toFlag);
  }

  /**
   * Transition a pending flag to approved/dismissed.
   * Returns null if the flag does not exist or was already resolved —
   * guards against double-enforcement from concurrent reviewers.
   */
  async resolve(
    id: number,
    status: Exclude<FlagStatus, 'pending'>,
    resolvedBy: string,
    note: string | null,
  ): Promise<Flag | null> {
    const { rows } = await this.pool.query<FlagRow>(
      `UPDATE flags
       SET status = $2, resolved_at = now(), resolved_by = $3, resolution_note = $4
       WHERE id = $1 AND status = 'pending'
       RETURNING *`,
      [id, status, resolvedBy, note],
    );
    return rows[0] ? toFlag(rows[0]) : null;
  }

  /** Return an erroneously-resolved flag to the pending queue. */
  async reopen(id: number): Promise<void> {
    await this.pool.query(
      `UPDATE flags
       SET status = 'pending', resolved_at = NULL, resolved_by = NULL, resolution_note = NULL
       WHERE id = $1`,
      [id],
    );
  }

  /** Flags raised for an account in the trailing window (any status). */
  async countRecentForAccount(account: string, windowSeconds: number): Promise<number> {
    const { rows } = await this.pool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM flags
       WHERE account = $1 AND created_at > now() - make_interval(secs => $2)`,
      [account, windowSeconds],
    );
    return Number(rows[0]?.n ?? 0);
  }
}
