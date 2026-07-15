import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import pg from 'pg';
import { migrate } from '../migrate.js';
import { ReviewersRepo } from './reviewers.js';

const TEST_DB_URL =
  process.env.TEST_DATABASE_URL ?? 'postgres://guardian@localhost:5433/guardian_test';

const ALICE = 'GDOZTGU25B6RPIEN7E36SI6FTOIF77TS5OY7J7FSYKMOMBNORGV72KJL';
const BOB = 'GDZXJVHBAH4A77THBFCNVMZYAEBNPY7SIPHDGL5YZL4HA5LDGIDCIIUZ';

let pool: pg.Pool;
let reviewers: ReviewersRepo;

beforeAll(async () => {
  await migrate(TEST_DB_URL);
  pool = new pg.Pool({ connectionString: TEST_DB_URL, max: 4 });
  reviewers = new ReviewersRepo(pool);
});

beforeEach(async () => {
  await pool.query('TRUNCATE reviewers CASCADE');
});

afterAll(async () => {
  await pool.end();
});

describe('ReviewersRepo', () => {
  test('adds a reviewer and authorizes them', async () => {
    const added = await reviewers.add(ALICE, 'ops lead');

    expect(added.address).toBe(ALICE);
    expect(added.label).toBe('ops lead');
    expect(added.addedAt).toBeInstanceOf(Date);
    expect(await reviewers.isAuthorized(ALICE)).toBe(true);
  });

  test('an unknown address is not authorized', async () => {
    expect(await reviewers.isAuthorized(BOB)).toBe(false);
  });

  test('add is idempotent for the same address', async () => {
    await reviewers.add(ALICE, 'first');
    await reviewers.add(ALICE, 'second');

    const all = await reviewers.list();

    expect(all).toHaveLength(1);
    expect(all[0]?.label).toBe('second');
  });

  test('a deactivated reviewer is no longer authorized', async () => {
    await reviewers.add(ALICE, 'ops lead');

    await reviewers.deactivate(ALICE);

    expect(await reviewers.isAuthorized(ALICE)).toBe(false);
  });

  test('deactivating preserves the row for audit attribution', async () => {
    await reviewers.add(ALICE, 'ops lead');

    await reviewers.deactivate(ALICE);

    // list() shows only active reviewers...
    expect(await reviewers.list()).toHaveLength(0);
    // ...but the record survives, so past resolutions stay attributable.
    const all = await reviewers.list(true);
    expect(all).toHaveLength(1);
    expect(all[0]?.address).toBe(ALICE);
    expect(all[0]?.revokedAt).toBeInstanceOf(Date);
  });

  test('deactivating an unknown address is a no-op', async () => {
    await expect(reviewers.deactivate(BOB)).resolves.toBeUndefined();

    expect(await reviewers.list(true)).toHaveLength(0);
  });

  test('deactivating is idempotent and keeps the original revocation time', async () => {
    await reviewers.add(ALICE, null);
    await reviewers.deactivate(ALICE);
    const first = (await reviewers.list(true))[0]?.revokedAt;

    await reviewers.deactivate(ALICE);

    expect((await reviewers.list(true))[0]?.revokedAt).toEqual(first);
  });

  test('re-adding a revoked reviewer reinstates them but keeps their original addedAt', async () => {
    const original = await reviewers.add(ALICE, 'ops lead');
    await reviewers.deactivate(ALICE);

    const reinstated = await reviewers.add(ALICE, 'ops lead returned');

    expect(await reviewers.isAuthorized(ALICE)).toBe(true);
    expect(reinstated.addedAt).toEqual(original.addedAt);
    expect((await reviewers.list(true))[0]?.revokedAt).toBeNull();
  });

  test('lists only active reviewers by default, oldest first', async () => {
    await reviewers.add(ALICE, 'first');
    await reviewers.add(BOB, 'second');
    await reviewers.deactivate(BOB);

    const active = await reviewers.list();

    expect(active).toHaveLength(1);
    expect(active[0]?.address).toBe(ALICE);
  });

  test('rejects an address that is not a Stellar public key', async () => {
    await expect(reviewers.add('not-an-address', null)).rejects.toThrow();
    await expect(reviewers.add(ALICE.toLowerCase(), null)).rejects.toThrow();
  });
});
