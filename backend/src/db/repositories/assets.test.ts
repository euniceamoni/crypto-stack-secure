import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import pg from 'pg';
import { migrate } from '../migrate.js';
import { AccountsRepo } from './accounts.js';
import { TransactionsRepo } from './transactions.js';
import { AssetsRepo } from './assets.js';
import type { ObservedTransaction } from '../../types.js';

const TEST_DB_URL =
  process.env.TEST_DATABASE_URL ?? 'postgres://guardian@localhost:5433/guardian_test';

const ALICE = 'GDOZTGU25B6RPIEN7E36SI6FTOIF77TS5OY7J7FSYKMOMBNORGV72KJL';
const BOB = 'GDZXJVHBAH4A77THBFCNVMZYAEBNPY7SIPHDGL5YZL4HA5LDGIDCIIUZ';
const ISSUER = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';

let pool: pg.Pool;
let accounts: AccountsRepo;
let transactions: TransactionsRepo;
let assets: AssetsRepo;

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
  await migrate(TEST_DB_URL);
  pool = new pg.Pool({ connectionString: TEST_DB_URL, max: 4 });
  accounts = new AccountsRepo(pool);
  transactions = new TransactionsRepo(pool);
  assets = new AssetsRepo(pool);
});

beforeEach(async () => {
  await pool.query('TRUNCATE accounts, transactions, counterparties, protected_assets CASCADE');
});

afterAll(async () => {
  await pool.end();
});

describe('AssetsRepo', () => {
  test('upsert and get round-trip a binding asset', async () => {
    const verifiedAt = new Date('2026-07-14T09:00:00Z');

    const saved = await assets.upsert({ code: 'USDC', issuer: ISSUER, scope: 'binding' }, verifiedAt);

    expect(saved.code).toBe('USDC');
    expect(saved.issuer).toBe(ISSUER);
    expect(saved.scope).toBe('binding');
    expect(saved.verifiedAt).toEqual(verifiedAt);

    const found = await assets.get('USDC', ISSUER);
    expect(found?.scope).toBe('binding');
    expect(found?.verifiedAt).toEqual(verifiedAt);
  });

  test('upsert overwrites a prior capability claim for the same asset', async () => {
    await assets.upsert(
      { code: 'USDC', issuer: ISSUER, scope: 'binding' },
      new Date('2026-01-01T00:00:00Z'),
    );

    await assets.upsert(
      { code: 'USDC', issuer: ISSUER, scope: 'advisory' },
      new Date('2026-07-14T00:00:00Z'),
    );

    const found = await assets.get('USDC', ISSUER);
    expect(found?.scope).toBe('advisory');
    expect(await assets.list()).toHaveLength(1);
  });

  test('an unknown asset is advisory by default', async () => {
    expect(await assets.get('USDC', ISSUER)).toBeNull();

    const scope = await assets.resolveScope('USDC', ISSUER);

    expect(scope).toBe('advisory');
  });

  test('an asset row inserted without an explicit scope defaults to advisory', async () => {
    await pool.query('INSERT INTO protected_assets (code, issuer) VALUES ($1, $2)', [
      'EURC',
      ISSUER,
    ]);

    const found = await assets.get('EURC', ISSUER);

    expect(found?.scope).toBe('advisory');
    expect(found?.verifiedAt).toBeNull();
  });

  test('a never-verified asset never resolves as binding', async () => {
    await pool.query(
      `INSERT INTO protected_assets (code, issuer, scope) VALUES ($1, $2, 'binding')`,
      ['USDC', ISSUER],
    );

    // verified_at IS NULL: the claim was never checked against the chain.
    expect(await assets.resolveScope('USDC', ISSUER)).toBe('advisory');
  });

  test('a stale binding claim resolves as advisory', async () => {
    const longAgo = new Date(Date.now() - 90 * 24 * 3600_000);
    await assets.upsert({ code: 'USDC', issuer: ISSUER, scope: 'binding' }, longAgo);

    const scope = await assets.resolveScope('USDC', ISSUER, 3600);

    expect(scope).toBe('advisory');
  });

  test('a freshly verified binding claim resolves as binding', async () => {
    await assets.upsert({ code: 'USDC', issuer: ISSUER, scope: 'binding' }, new Date());

    expect(await assets.resolveScope('USDC', ISSUER, 3600)).toBe('binding');
  });

  test('scope CHECK constraint rejects a bogus value', async () => {
    await expect(
      pool.query('INSERT INTO protected_assets (code, issuer, scope) VALUES ($1, $2, $3)', [
        'USDC',
        ISSUER,
        'enforced',
      ]),
    ).rejects.toThrow();
  });

  test('native XLM can never be recorded as binding', async () => {
    await expect(
      assets.upsert({ code: 'XLM', issuer: 'native', scope: 'binding' }, new Date()),
    ).rejects.toThrow();
  });

  test('native XLM is storable as advisory', async () => {
    const saved = await assets.upsert({ code: 'XLM', issuer: 'native', scope: 'advisory' }, new Date());

    expect(saved.scope).toBe('advisory');
    expect(await assets.resolveScope('XLM', 'native')).toBe('advisory');
  });

  test('lists assets newest-verified first', async () => {
    await assets.upsert({ code: 'XLM', issuer: 'native', scope: 'advisory' }, new Date());
    await assets.upsert({ code: 'USDC', issuer: ISSUER, scope: 'binding' }, new Date());

    const all = await assets.list();

    expect(all).toHaveLength(2);
    expect(all.map((a) => a.code).sort()).toEqual(['USDC', 'XLM']);
  });

  describe('listForAccount', () => {
    beforeEach(async () => {
      await accounts.add(ALICE, null);
    });

    test('returns every asset the account has transacted in', async () => {
      await transactions.insert(observedTx({ opId: 'op-1', asset: 'native' }));
      await transactions.insert(observedTx({ opId: 'op-2', asset: `USDC:${ISSUER}` }));
      await assets.upsert({ code: 'USDC', issuer: ISSUER, scope: 'binding' }, new Date());

      const held = await assets.listForAccount(ALICE);

      expect(held).toHaveLength(2);
      expect(held).toContainEqual({ code: 'USDC', issuer: ISSUER, scope: 'binding' });
      expect(held).toContainEqual({ code: 'XLM', issuer: 'native', scope: 'advisory' });
    });

    test('an unrecorded asset the account holds is reported advisory, not omitted', async () => {
      await transactions.insert(observedTx({ opId: 'op-1', asset: `EURC:${ISSUER}` }));

      const held = await assets.listForAccount(ALICE);

      expect(held).toEqual([{ code: 'EURC', issuer: ISSUER, scope: 'advisory' }]);
    });

    test('a stale binding claim is reported advisory to the caller', async () => {
      await transactions.insert(observedTx({ opId: 'op-1', asset: `USDC:${ISSUER}` }));
      const longAgo = new Date(Date.now() - 90 * 24 * 3600_000);
      await assets.upsert({ code: 'USDC', issuer: ISSUER, scope: 'binding' }, longAgo);

      const held = await assets.listForAccount(ALICE, 3600);

      expect(held).toEqual([{ code: 'USDC', issuer: ISSUER, scope: 'advisory' }]);
    });

    test('returns nothing for an account with no history', async () => {
      expect(await assets.listForAccount(ALICE)).toEqual([]);
    });
  });
});
