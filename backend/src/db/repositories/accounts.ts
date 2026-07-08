import type pg from 'pg';
import type { AutomationLevel, MonitoredAccount } from '../../types.js';

interface AccountRow {
  address: string;
  label: string | null;
  monitoring_enabled: boolean;
  automation_level: AutomationLevel;
  created_at: Date;
}

function toAccount(row: AccountRow): MonitoredAccount {
  return {
    address: row.address,
    label: row.label,
    monitoringEnabled: row.monitoring_enabled,
    automationLevel: row.automation_level,
    createdAt: row.created_at,
  };
}

export class AccountsRepo {
  constructor(private readonly pool: pg.Pool) {}

  /** Add an account to monitoring. Idempotent; keeps the first label. */
  async add(address: string, label: string | null): Promise<void> {
    await this.pool.query(
      `INSERT INTO accounts (address, label) VALUES ($1, $2)
       ON CONFLICT (address) DO NOTHING`,
      [address, label],
    );
  }

  async remove(address: string): Promise<void> {
    await this.pool.query('DELETE FROM accounts WHERE address = $1', [address]);
  }

  async get(address: string): Promise<MonitoredAccount | null> {
    const { rows } = await this.pool.query<AccountRow>(
      'SELECT * FROM accounts WHERE address = $1',
      [address],
    );
    return rows[0] ? toAccount(rows[0]) : null;
  }

  async list(): Promise<MonitoredAccount[]> {
    const { rows } = await this.pool.query<AccountRow>(
      'SELECT * FROM accounts ORDER BY created_at',
    );
    return rows.map(toAccount);
  }

  async listMonitored(): Promise<MonitoredAccount[]> {
    const { rows } = await this.pool.query<AccountRow>(
      'SELECT * FROM accounts WHERE monitoring_enabled ORDER BY created_at',
    );
    return rows.map(toAccount);
  }

  async setAutomationLevel(address: string, level: AutomationLevel): Promise<void> {
    await this.pool.query('UPDATE accounts SET automation_level = $2 WHERE address = $1', [
      address,
      level,
    ]);
  }
}
