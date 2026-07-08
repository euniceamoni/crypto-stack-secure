import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import pg from 'pg';
import { migrate } from './migrate.js';
import { AccountsRepo } from './repositories/accounts.js';
import { TransactionsRepo } from './repositories/transactions.js';
import { FlagsRepo } from './repositories/flags.js';
import { AuditRepo } from './repositories/audit.js';
import { DenylistRepo } from './repositories/denylist.js';
import { CursorRepo } from './repositories/cursor.js';
import type { ObservedTransaction } from '../types.js';

const TEST_DB_URL =
  process.env.TEST_DATABASE_URL ?? 'postgres://guardian@localhost:5433/guardian_test';

const ALICE = 'GDOZTGU25B6RPIEN7E36SI6FTOIF77TS5OY7J7FSYKMOMBNORGV72KJL';
const BOB = 'GDZXJVHBAH4A77THBFCNVMZYAEBNPY7SIPHDGL5YZL4HA5LDGIDCIIUZ';

let pool: pg.Pool;
let accounts: AccountsRepo;
let transactions: TransactionsRepo;
let flags: FlagsRepo;
let audit: AuditRepo;
let denylist: DenylistRepo;
let cursors: CursorRepo;

function observedTx(overrides: Partial<ObservedTransaction> = {}): ObservedTransaction {
  return {
    txHash: 'abc123',
    opId: 'op-1',
    account: ALICE,
    counterparty: BOB,
    direction: 'out',
    asset: 'native',
    amount: '100.5000000',
    memo: null,
    ledger: 1000,
    occurredAt: new Date('2026-07-08T10:00:00Z'),
    ...overrides,
  };
}

beforeAll(async () => {
  const admin = new pg.Client({
    connectionString: TEST_DB_URL.replace(/\/[^/]+$/, '/postgres'),
  });
  await admin.connect();
  const dbName = TEST_DB_URL.split('/').pop();
  const { rowCount } = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [
    dbName,
  ]);
  if (!rowCount) await admin.query(`CREATE DATABASE ${dbName}`);
  await admin.end();

  await migrate(TEST_DB_URL);
  pool = new pg.Pool({ connectionString: TEST_DB_URL, max: 4 });
  accounts = new AccountsRepo(pool);
  transactions = new TransactionsRepo(pool);
  flags = new FlagsRepo(pool);
  audit = new AuditRepo(pool);
  denylist = new DenylistRepo(pool);
  cursors = new CursorRepo(pool);
});

beforeEach(async () => {
  await pool.query(
    'TRUNCATE accounts, transactions, counterparties, policy_state, flags, denylist, audit_log, listener_cursor CASCADE',
  );
});

afterAll(async () => {
  await pool.end();
});

describe('AccountsRepo', () => {
  test('adds and lists monitored accounts', async () => {
    await accounts.add(ALICE, 'alice test');

    const all = await accounts.list();

    expect(all).toHaveLength(1);
    expect(all[0]?.address).toBe(ALICE);
    expect(all[0]?.label).toBe('alice test');
    expect(all[0]?.monitoringEnabled).toBe(true);
    expect(all[0]?.automationLevel).toBe('manual');
  });

  test('add is idempotent for the same address', async () => {
    await accounts.add(ALICE, 'first');
    await accounts.add(ALICE, 'second');

    const all = await accounts.list();
    expect(all).toHaveLength(1);
  });

  test('removes an account', async () => {
    await accounts.add(ALICE, null);

    await accounts.remove(ALICE);

    expect(await accounts.list()).toHaveLength(0);
  });

  test('sets automation level', async () => {
    await accounts.add(ALICE, null);

    await accounts.setAutomationLevel(ALICE, 'notify');

    const found = await accounts.get(ALICE);
    expect(found?.automationLevel).toBe('notify');
  });
});

describe('TransactionsRepo', () => {
  beforeEach(async () => {
    await accounts.add(ALICE, null);
  });

  test('inserts an observed transaction and updates counterparty edge', async () => {
    const inserted = await transactions.insert(observedTx());

    expect(inserted).toBe(true);
    const recent = await transactions.recentForAccount(ALICE, 10);
    expect(recent).toHaveLength(1);
    expect(recent[0]?.amount).toBe('100.5000000');

    const seen = await transactions.hasSeenCounterparty(ALICE, BOB);
    expect(seen).toBe(true);
    expect(await transactions.hasSeenCounterparty(ALICE, 'GUNKNOWN')).toBe(false);
  });

  test('duplicate op is ignored (idempotent ingestion)', async () => {
    await transactions.insert(observedTx());
    const second = await transactions.insert(observedTx());

    expect(second).toBe(false);
    expect(await transactions.recentForAccount(ALICE, 10)).toHaveLength(1);
  });

  test('counts transactions in a rolling window', async () => {
    const now = new Date('2026-07-08T10:00:00Z');
    await transactions.insert(observedTx({ opId: 'op-1', occurredAt: now }));
    await transactions.insert(
      observedTx({ opId: 'op-2', occurredAt: new Date(now.getTime() - 60_000) }),
    );
    await transactions.insert(
      observedTx({ opId: 'op-3', occurredAt: new Date(now.getTime() - 3 * 3600_000) }),
    );

    const count = await transactions.countInWindow(ALICE, now, 3600);

    expect(count).toBe(2);
  });

  test('computes amount stats over history', async () => {
    await transactions.insert(observedTx({ opId: 'op-1', amount: '100.0000000' }));
    await transactions.insert(observedTx({ opId: 'op-2', amount: '200.0000000' }));

    const stats = await transactions.amountStats(ALICE);

    expect(stats.count).toBe(2);
    expect(Number(stats.avg)).toBeCloseTo(150);
    expect(Number(stats.p95)).toBeGreaterThan(100);
  });
});

describe('FlagsRepo', () => {
  beforeEach(async () => {
    await accounts.add(ALICE, null);
  });

  test('creates a pending flag and lists it in the queue', async () => {
    const flag = await flags.create(ALICE, 'abc123', {
      score: 75,
      tier: 'high',
      signals: [{ rule: 'size_anomaly', score: 75, detail: '10x above p95' }],
    });

    expect(flag.status).toBe('pending');
    const pending = await flags.listByStatus('pending');
    expect(pending).toHaveLength(1);
    expect(pending[0]?.reasons[0]?.rule).toBe('size_anomaly');
  });

  test('resolves a flag with approval', async () => {
    const flag = await flags.create(ALICE, null, {
      score: 80,
      tier: 'high',
      signals: [],
    });

    const resolved = await flags.resolve(flag.id, 'approved', 'ops@guardian', 'confirmed fraud');

    expect(resolved?.status).toBe('approved');
    expect(resolved?.resolvedBy).toBe('ops@guardian');
    expect(await flags.listByStatus('pending')).toHaveLength(0);
  });

  test('resolving an already-resolved flag returns null', async () => {
    const flag = await flags.create(ALICE, null, { score: 80, tier: 'high', signals: [] });
    await flags.resolve(flag.id, 'dismissed', 'ops', null);

    const again = await flags.resolve(flag.id, 'approved', 'ops2', null);

    expect(again).toBeNull();
  });

  test('recent flag count for velocity of enforcement', async () => {
    await flags.create(ALICE, null, { score: 50, tier: 'medium', signals: [] });

    const count = await flags.countRecentForAccount(ALICE, 3600);

    expect(count).toBe(1);
  });
});

describe('DenylistRepo', () => {
  test('checks membership', async () => {
    await denylist.add(BOB, 'known mixer');

    expect(await denylist.contains(BOB)).toBe(true);
    expect(await denylist.contains(ALICE)).toBe(false);
  });
});

describe('AuditRepo', () => {
  test('records and lists entries newest-first', async () => {
    await audit.record('listener', 'tx_ingested', ALICE, { opId: 'op-1' });
    await audit.record('ops@guardian', 'flag_approved', ALICE, { flagId: 1 });

    const entries = await audit.list(10);

    expect(entries).toHaveLength(2);
    expect(entries[0]?.action).toBe('flag_approved');
    expect(entries[1]?.details).toEqual({ opId: 'op-1' });
  });
});

describe('CursorRepo', () => {
  test('round-trips a cursor', async () => {
    expect(await cursors.get('horizon:' + ALICE)).toBeNull();

    await cursors.set('horizon:' + ALICE, '12345-1');
    await cursors.set('horizon:' + ALICE, '12345-2');

    expect(await cursors.get('horizon:' + ALICE)).toBe('12345-2');
  });
});
