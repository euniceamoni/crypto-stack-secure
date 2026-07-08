import type pg from 'pg';
import type { ObservedTransaction, StoredTransaction } from '../../types.js';

interface TxRow {
  id: string;
  tx_hash: string;
  op_id: string;
  account: string;
  counterparty: string;
  direction: 'in' | 'out';
  asset: string;
  amount: string;
  memo: string | null;
  ledger: number;
  occurred_at: Date;
  ingested_at: Date;
}

function toStored(row: TxRow): StoredTransaction {
  return {
    id: Number(row.id),
    txHash: row.tx_hash,
    opId: row.op_id,
    account: row.account,
    counterparty: row.counterparty,
    direction: row.direction,
    asset: row.asset,
    amount: row.amount,
    memo: row.memo,
    ledger: row.ledger,
    occurredAt: row.occurred_at,
    ingestedAt: row.ingested_at,
  };
}

export interface AmountStats {
  count: number;
  avg: string | null;
  p95: string | null;
}

export class TransactionsRepo {
  constructor(private readonly pool: pg.Pool) {}

  /**
   * Persist an observed transaction and maintain the counterparty edge.
   * Returns false when the op was already ingested (idempotent).
   */
  async insert(tx: ObservedTransaction): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const { rowCount } = await client.query(
        `INSERT INTO transactions
           (tx_hash, op_id, account, counterparty, direction, asset, amount, memo, ledger, occurred_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         ON CONFLICT (op_id, account) DO NOTHING`,
        [
          tx.txHash,
          tx.opId,
          tx.account,
          tx.counterparty,
          tx.direction,
          tx.asset,
          tx.amount,
          tx.memo,
          tx.ledger,
          tx.occurredAt,
        ],
      );
      if (rowCount) {
        await client.query(
          `INSERT INTO counterparties (account, counterparty, first_seen, last_seen, tx_count, total_amount)
           VALUES ($1, $2, $3, $3, 1, $4)
           ON CONFLICT (account, counterparty) DO UPDATE SET
             last_seen = GREATEST(counterparties.last_seen, EXCLUDED.last_seen),
             tx_count = counterparties.tx_count + 1,
             total_amount = counterparties.total_amount + EXCLUDED.total_amount`,
          [tx.account, tx.counterparty, tx.occurredAt, tx.amount],
        );
      }
      await client.query('COMMIT');
      return rowCount === 1;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async recentForAccount(account: string, limit: number): Promise<StoredTransaction[]> {
    const { rows } = await this.pool.query<TxRow>(
      `SELECT * FROM transactions WHERE account = $1
       ORDER BY occurred_at DESC, id DESC LIMIT $2`,
      [account, limit],
    );
    return rows.map(toStored);
  }

  /**
   * Has this account ever transacted with this counterparty before?
   * Pass `excludeOpId` to ignore the transaction being scored, so the
   * answer is stable whether or not that tx is already persisted.
   */
  async hasSeenCounterparty(
    account: string,
    counterparty: string,
    excludeOpId?: string,
  ): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      `SELECT 1 FROM transactions
       WHERE account = $1 AND counterparty = $2 AND op_id IS DISTINCT FROM $3
       LIMIT 1`,
      [account, counterparty, excludeOpId ?? null],
    );
    return rowCount === 1;
  }

  /** Number of transactions for the account in the window ending at `at`. */
  async countInWindow(
    account: string,
    at: Date,
    windowSeconds: number,
    excludeOpId?: string,
  ): Promise<number> {
    const { rows } = await this.pool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM transactions
       WHERE account = $1
         AND occurred_at > $2::timestamptz - make_interval(secs => $3)
         AND occurred_at <= $2
         AND op_id IS DISTINCT FROM $4`,
      [account, at, windowSeconds, excludeOpId ?? null],
    );
    return Number(rows[0]?.n ?? 0);
  }

  /** Transactions just under a threshold within a window (structuring probe). */
  async countNearThreshold(
    account: string,
    at: Date,
    windowSeconds: number,
    threshold: string,
    marginRatio: number,
    excludeOpId?: string,
  ): Promise<number> {
    const { rows } = await this.pool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM transactions
       WHERE account = $1
         AND occurred_at > $2::timestamptz - make_interval(secs => $3)
         AND occurred_at <= $2
         AND amount >= $4::numeric * (1 - $5::numeric)
         AND amount < $4::numeric
         AND op_id IS DISTINCT FROM $6`,
      [account, at, windowSeconds, threshold, marginRatio, excludeOpId ?? null],
    );
    return Number(rows[0]?.n ?? 0);
  }

  /** Historical amount statistics for size-anomaly detection. */
  async amountStats(account: string, excludeOpId?: string): Promise<AmountStats> {
    const { rows } = await this.pool.query<{
      count: string;
      avg: string | null;
      p95: string | null;
    }>(
      `SELECT count(*)::text AS count,
              avg(amount)::text AS avg,
              percentile_cont(0.95) WITHIN GROUP (ORDER BY amount)::text AS p95
       FROM transactions WHERE account = $1 AND op_id IS DISTINCT FROM $2`,
      [account, excludeOpId ?? null],
    );
    const row = rows[0];
    return {
      count: Number(row?.count ?? 0),
      avg: row?.avg ?? null,
      p95: row?.p95 ?? null,
    };
  }
}
