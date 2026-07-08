import type pg from 'pg';
import type { AuditEntry } from '../../types.js';

interface AuditRow {
  id: string;
  actor: string;
  action: string;
  subject: string;
  details: Record<string, unknown>;
  created_at: Date;
}

export class AuditRepo {
  constructor(private readonly pool: pg.Pool) {}

  async record(
    actor: string,
    action: string,
    subject: string,
    details: Record<string, unknown> = {},
  ): Promise<void> {
    await this.pool.query(
      'INSERT INTO audit_log (actor, action, subject, details) VALUES ($1, $2, $3, $4)',
      [actor, action, subject, JSON.stringify(details)],
    );
  }

  async list(limit = 100): Promise<AuditEntry[]> {
    const { rows } = await this.pool.query<AuditRow>(
      'SELECT * FROM audit_log ORDER BY created_at DESC, id DESC LIMIT $1',
      [limit],
    );
    return rows.map((row) => ({
      id: Number(row.id),
      actor: row.actor,
      action: row.action,
      subject: row.subject,
      details: row.details,
      createdAt: row.created_at,
    }));
  }
}
