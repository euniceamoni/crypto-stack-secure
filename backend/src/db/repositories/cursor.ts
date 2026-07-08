import type pg from 'pg';

/** Resumption cursors so listeners survive restarts without re-ingesting. */
export class CursorRepo {
  constructor(private readonly pool: pg.Pool) {}

  async get(id: string): Promise<string | null> {
    const { rows } = await this.pool.query<{ cursor: string }>(
      'SELECT cursor FROM listener_cursor WHERE id = $1',
      [id],
    );
    return rows[0]?.cursor ?? null;
  }

  async set(id: string, cursor: string): Promise<void> {
    await this.pool.query(
      `INSERT INTO listener_cursor (id, cursor) VALUES ($1, $2)
       ON CONFLICT (id) DO UPDATE SET cursor = EXCLUDED.cursor, updated_at = now()`,
      [id, cursor],
    );
  }
}
