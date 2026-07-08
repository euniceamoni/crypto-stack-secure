import type pg from 'pg';

export class DenylistRepo {
  constructor(private readonly pool: pg.Pool) {}

  async add(address: string, reason: string): Promise<void> {
    await this.pool.query(
      `INSERT INTO denylist (address, reason) VALUES ($1, $2)
       ON CONFLICT (address) DO UPDATE SET reason = EXCLUDED.reason`,
      [address, reason],
    );
  }

  async remove(address: string): Promise<void> {
    await this.pool.query('DELETE FROM denylist WHERE address = $1', [address]);
  }

  async contains(address: string): Promise<boolean> {
    const { rowCount } = await this.pool.query('SELECT 1 FROM denylist WHERE address = $1', [
      address,
    ]);
    return rowCount === 1;
  }
}
