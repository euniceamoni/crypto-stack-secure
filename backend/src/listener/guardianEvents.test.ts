import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import pg from 'pg';
import { migrate } from '../db/migrate.js';
import { AccountsRepo } from '../db/repositories/accounts.js';
import { AuditRepo } from '../db/repositories/audit.js';
import { CursorRepo } from '../db/repositories/cursor.js';
import { PolicyStateRepo } from '../db/repositories/policyState.js';
import { GuardianEventsListener, type GuardianEvent } from './guardianEvents.js';

const TEST_DB_URL =
  process.env.TEST_DATABASE_URL ?? 'postgres://guardian@localhost:5433/guardian_test';

const ALICE = 'GDOZTGU25B6RPIEN7E36SI6FTOIF77TS5OY7J7FSYKMOMBNORGV72KJL';

let pool: pg.Pool;
let accounts: AccountsRepo;
let audit: AuditRepo;
let cursors: CursorRepo;
let policyState: PolicyStateRepo;

function frozenEvent(id: string): GuardianEvent {
  return {
    id,
    type: 'account_frozen',
    account: ALICE,
    data: 'velocity anomaly',
    ledger: 5000,
  };
}

class FakeEventsClient {
  events: GuardianEvent[] = [];
  async fetchEvents(_cursor: string | null): Promise<{ events: GuardianEvent[]; cursor: string | null }> {
    return { events: this.events, cursor: this.events.at(-1)?.id ?? null };
  }
}

beforeAll(async () => {
  await migrate(TEST_DB_URL);
  pool = new pg.Pool({ connectionString: TEST_DB_URL, max: 4 });
  accounts = new AccountsRepo(pool);
  audit = new AuditRepo(pool);
  cursors = new CursorRepo(pool);
  policyState = new PolicyStateRepo(pool);
});

beforeEach(async () => {
  await pool.query('TRUNCATE accounts, policy_state, audit_log, listener_cursor CASCADE');
  await accounts.add(ALICE, null);
});

afterAll(async () => {
  await pool.end();
});

describe('GuardianEventsListener', () => {
  test('account_frozen event sets mirrored status and writes audit entry', async () => {
    const client = new FakeEventsClient();
    client.events = [frozenEvent('evt-1')];
    const listener = new GuardianEventsListener({ policyState, audit, cursors, client });

    await listener.tick();

    expect((await policyState.get(ALICE))?.status).toBe('frozen');
    const entries = await audit.list(10);
    expect(entries[0]?.action).toBe('account_frozen');
    expect(entries[0]?.subject).toBe(ALICE);
    expect(entries[0]?.actor).toBe('guardian-contract');
  });

  test('account_unfrozen event returns status to active', async () => {
    const client = new FakeEventsClient();
    client.events = [frozenEvent('evt-1')];
    const listener = new GuardianEventsListener({ policyState, audit, cursors, client });
    await listener.tick();

    client.events = [
      { id: 'evt-2', type: 'account_unfrozen', account: ALICE, data: ['GAPPROVER'], ledger: 5001 },
    ];
    await listener.tick();

    expect((await policyState.get(ALICE))?.status).toBe('active');
  });

  test('policy_set event upserts policy row and records sync time', async () => {
    const client = new FakeEventsClient();
    client.events = [
      { id: 'evt-1', type: 'policy_set', account: ALICE, data: ALICE, ledger: 4999 },
    ];
    const listener = new GuardianEventsListener({ policyState, audit, cursors, client });

    await listener.tick();

    const state = await policyState.get(ALICE);
    expect(state?.status).toBe('active');
    expect(state?.syncedAt).toBeInstanceOf(Date);
  });

  test('persists the page cursor even when a page contains no events', async () => {
    const client = {
      async fetchEvents(_cursor: string | null) {
        return { events: [], cursor: 'page-cursor-2' };
      },
    };
    const listener = new GuardianEventsListener({ policyState, audit, cursors, client });

    await listener.tick();

    expect(await cursors.get('guardian-events')).toBe('page-cursor-2');
  });

  test('advances cursor so events are not reprocessed', async () => {
    const client = new FakeEventsClient();
    client.events = [frozenEvent('evt-1')];
    const listener = new GuardianEventsListener({ policyState, audit, cursors, client });

    await listener.tick();
    await listener.tick();

    expect(await cursors.get('guardian-events')).toBe('evt-1');
    // audit has exactly one frozen entry despite two ticks returning same batch
    const entries = await audit.list(10);
    expect(entries.filter((e) => e.action === 'account_frozen')).toHaveLength(1);
  });
});
