import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import pg from 'pg';
import { migrate } from '../db/migrate.js';
import { AccountsRepo } from '../db/repositories/accounts.js';
import { TransactionsRepo } from '../db/repositories/transactions.js';
import { CursorRepo } from '../db/repositories/cursor.js';
import { HorizonListener } from './listener.js';
import type { HorizonPaymentRecord } from './mapPayment.js';
import type { ObservedTransaction } from '../types.js';

const TEST_DB_URL =
  process.env.TEST_DATABASE_URL ?? 'postgres://guardian@localhost:5433/guardian_test';

const ALICE = 'GDOZTGU25B6RPIEN7E36SI6FTOIF77TS5OY7J7FSYKMOMBNORGV72KJL';
const BOB = 'GDZXJVHBAH4A77THBFCNVMZYAEBNPY7SIPHDGL5YZL4HA5LDGIDCIIUZ';

let pool: pg.Pool;
let accounts: AccountsRepo;
let transactions: TransactionsRepo;
let cursors: CursorRepo;

function record(id: string, amount: string): HorizonPaymentRecord {
  return {
    id,
    paging_token: id,
    transaction_hash: `hash-${id}`,
    transaction_successful: true,
    type: 'payment',
    created_at: '2026-07-08T10:00:00Z',
    asset_type: 'native',
    from: BOB,
    to: ALICE,
    amount,
  };
}

class FakeClient {
  pages = new Map<string, HorizonPaymentRecord[]>();
  calls: Array<{ account: string; cursor: string | null }> = [];

  async fetchPayments(account: string, cursor: string | null): Promise<HorizonPaymentRecord[]> {
    this.calls.push({ account, cursor });
    const all = this.pages.get(account) ?? [];
    if (!cursor) return all;
    return all.filter((r) => BigInt(r.paging_token) > BigInt(cursor));
  }
}

beforeAll(async () => {
  await migrate(TEST_DB_URL);
  pool = new pg.Pool({ connectionString: TEST_DB_URL, max: 4 });
  accounts = new AccountsRepo(pool);
  transactions = new TransactionsRepo(pool);
  cursors = new CursorRepo(pool);
});

beforeEach(async () => {
  await pool.query('TRUNCATE accounts, transactions, counterparties, listener_cursor CASCADE');
  await accounts.add(ALICE, null);
});

afterAll(async () => {
  await pool.end();
});

describe('HorizonListener.tick', () => {
  test('ingests new payments and advances the cursor', async () => {
    const client = new FakeClient();
    client.pages.set(ALICE, [record('100', '10.0000000'), record('200', '20.0000000')]);
    const listener = new HorizonListener({ accounts, transactions, cursors, client });

    const ingested = await listener.tick();

    expect(ingested).toBe(2);
    expect(await cursors.get(`horizon:${ALICE}`)).toBe('200');
    expect(await transactions.recentForAccount(ALICE, 10)).toHaveLength(2);
  });

  test('second tick resumes from cursor and ingests nothing new', async () => {
    const client = new FakeClient();
    client.pages.set(ALICE, [record('100', '10.0000000')]);
    const listener = new HorizonListener({ accounts, transactions, cursors, client });

    await listener.tick();
    const second = await listener.tick();

    expect(second).toBe(0);
    expect(client.calls[1]?.cursor).toBe('100');
  });

  test('invokes onTransaction for each newly ingested transaction', async () => {
    const client = new FakeClient();
    client.pages.set(ALICE, [record('100', '10.0000000')]);
    const seen: ObservedTransaction[] = [];
    const listener = new HorizonListener({
      accounts,
      transactions,
      cursors,
      client,
      onTransaction: async (tx) => {
        seen.push(tx);
      },
    });

    await listener.tick();

    expect(seen).toHaveLength(1);
    expect(seen[0]?.amount).toBe('10.0000000');
  });

  test('a failing account does not block other accounts', async () => {
    await accounts.add(BOB, null);
    const client = new FakeClient();
    client.pages.set(BOB, [
      {
        ...record('300', '5.0000000'),
        from: ALICE,
        to: BOB,
      },
    ]);
    client.fetchPayments = async (account, cursor) => {
      if (account === ALICE) throw new Error('horizon 503');
      return FakeClient.prototype.fetchPayments.call(client, account, cursor);
    };
    const listener = new HorizonListener({ accounts, transactions, cursors, client });

    const ingested = await listener.tick();

    expect(ingested).toBe(1);
    expect(await transactions.recentForAccount(BOB, 10)).toHaveLength(1);
  });
});
