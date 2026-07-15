import type pg from 'pg';
import type { Reviewer } from '../../types.js';

/** A stored reviewer, including revocation state. */
export interface StoredReviewer extends Reviewer {
  /** When authority was withdrawn; null = currently authorized. */
  revokedAt: Date | null;
}

interface ReviewerRow {
  address: string;
  label: string | null;
  added_at: Date;
  revoked_at: Date | null;
}

function toReviewer(row: ReviewerRow): StoredReviewer {
  return {
    address: row.address,
    label: row.label,
    addedAt: row.added_at,
    revokedAt: row.revoked_at,
  };
}

export class ReviewersRepo {
  constructor(private readonly pool: pg.Pool) {}

  /**
   * Grant review authority to an address. Idempotent, and reinstates a
   * previously revoked reviewer while preserving their original added_at so
   * the allowlist's history is not rewritten by a re-add.
   */
  async add(address: string, label: string | null): Promise<StoredReviewer> {
    const { rows } = await this.pool.query<ReviewerRow>(
      `INSERT INTO reviewers (address, label)
       VALUES ($1, $2)
       ON CONFLICT (address) DO UPDATE
         SET label = EXCLUDED.label,
             revoked_at = NULL
       RETURNING address, label, added_at, revoked_at`,
      [address, label],
    );
    // INSERT ... RETURNING always yields a row; a bad address throws on CHECK.
    return toReviewer(rows[0] as ReviewerRow);
  }

  /**
   * Withdraw review authority. Soft delete by design — see the revoked_at
   * comment in 0002: the row must outlive the reviewer so their past
   * approvals stay attributable. Idempotent, and keeps the first revocation
   * time, since that is when their authority actually ended.
   */
  async deactivate(address: string): Promise<void> {
    await this.pool.query(
      `UPDATE reviewers SET revoked_at = now()
        WHERE address = $1 AND revoked_at IS NULL`,
      [address],
    );
  }

  /** Active reviewers, oldest first; pass `includeRevoked` for the full roster. */
  async list(includeRevoked = false): Promise<StoredReviewer[]> {
    const { rows } = await this.pool.query<ReviewerRow>(
      `SELECT address, label, added_at, revoked_at
         FROM reviewers
        WHERE $1::boolean OR revoked_at IS NULL
        ORDER BY added_at`,
      [includeRevoked],
    );
    return rows.map(toReviewer);
  }

  /**
   * Whether an address may approve or dismiss flags right now. This is the
   * whole authorization decision — it must stay a closed question with a
   * boolean answer, and must fail closed for anything not explicitly allowed.
   */
  async isAuthorized(address: string): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      'SELECT 1 FROM reviewers WHERE address = $1 AND revoked_at IS NULL',
      [address],
    );
    return rowCount === 1;
  }
}
