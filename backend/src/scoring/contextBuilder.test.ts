import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import pg from 'pg';
import { migrate } from '../db/migrate.js';
import { AccountsRepo } from '../db/repositories/accounts.js';
import { TransactionsRepo } from '../db/repositories/transactions.js';
import { DenylistRepo } from '../db/repositories/denylist.js';
import { PolicyStateRepo } from '../db/repositories/policyState.js';
import { ContextBuilder } from './contextBuilder.js';
import { RiskEngine, DEFAULT_RULES } from './engine.js';
import type { ObservedTransaction } from '../types.js';

const TEST_DB_URL =
  process.env.TEST_DATABASE_URL ?? 'postgres://guardian@localhost:5433/guardian_test';

const ALICE = 'GDOZTGU25B6RPIEN7E36SI6FTOIF77TS5OY7J7FSYKMOMBNORGV72KJL';
const BOB = 'GDZXJVHBAH4A77THBFCNVMZYAEBNPY7SIPHDGL5YZL4HA5LDGIDCIIUZ';

let pool: pg.Pool;
let accounts: AccountsRepo;
let transactions: TransactionsRepo;
let denylist: DenylistRepo;
let policyState: PolicyStateRepo;
let builder: ContextBuilder;

let opSeq = 0;
function tx(overrides: Partial<ObservedTransaction> = {}): ObservedTransaction {
  opSeq += 1;
  return {
    txHash: `hash-${opSeq}`,
    opId: `op-${opSeq}`,
    account: ALICE,
    counterparty: BOB,
    direction: 'out',
    asset: 'native',
    amount: '100.0000000',
    memo: null,
    ledger: 1000 + opSeq,
    occurredAt: new Date('2026-07-08T10:00:00Z'),
    ...overrides,
  };
}

beforeAll(async () => {
  await migrate(TEST_DB_URL);
  pool = new pg.Pool({ connectionString: TEST_DB_URL, max: 4 });
  accounts = new AccountsRepo(pool);
  transactions = new TransactionsRepo(pool);
  denylist = new DenylistRepo(pool);
  policyState = new PolicyStateRepo(pool);
  builder = new ContextBuilder({ transactions, denylist, policyState });
});

beforeEach(async () => {
  await pool.query(
    'TRUNCATE accounts, transactions, counterparties, policy_state, denylist CASCADE',
  );
  await accounts.add(ALICE, null);
});

afterAll(async () => {
  await pool.end();
});

describe('ContextBuilder', () => {
  test('flags a new counterparty on first contact, then recognizes it', async () => {
    const first = tx();
    let ctx = await builder.build(first);
    expect(ctx.isNewCounterparty).toBe(true);

    await transactions.insert(first);
    ctx = await builder.build(tx());
    expect(ctx.isNewCounterparty).toBe(false);
  });

  test('reads denylist and mirrored policy threshold', async () => {
    await denylist.add(BOB, 'mixer');
    await policyState.upsertPolicy(ALICE, {
      maxTxAmount: '500.0000000',
      allowlistMode: false,
      allowedCounterparties: [],
      approvers: [ALICE],
      unfreezeThreshold: 1,
    });

    const ctx = await builder.build(tx());

    expect(ctx.isDenylisted).toBe(true);
    expect(ctx.policyMaxAmount).toBe('500.0000000');
  });

  test('window counts include the incoming transaction itself', async () => {
    const at = new Date('2026-07-08T10:00:00Z');
    for (let i = 0; i < 3; i += 1) {
      await transactions.insert(tx({ occurredAt: new Date(at.getTime() - i * 1000) }));
    }

    const ctx = await builder.build(tx({ occurredAt: at }));

    expect(ctx.txCountInWindow).toBe(4); // 3 stored + this one
  });

  test('end-to-end: structuring sequence under the policy limit scores high', async () => {
    await policyState.upsertPolicy(ALICE, {
      maxTxAmount: '1000.0000000',
      allowlistMode: false,
      allowedCounterparties: [],
      approvers: [ALICE],
      unfreezeThreshold: 1,
    });
    // Build history so counterparty is known and stats exist.
    const base = new Date('2026-07-08T09:00:00Z');
    for (let i = 0; i < 6; i += 1) {
      await transactions.insert(
        tx({ amount: '100.0000000', occurredAt: new Date(base.getTime() + i * 60_000) }),
      );
    }
    // Three quick payments at 95% of the limit.
    const at = new Date('2026-07-08T10:00:00Z');
    for (let i = 0; i < 2; i += 1) {
      await transactions.insert(
        tx({ amount: '950.0000000', occurredAt: new Date(at.getTime() - (i + 1) * 60_000) }),
      );
    }
    const incoming = tx({ amount: '950.0000000', occurredAt: at });

    const ctx = await builder.build(incoming);
    const assessment = new RiskEngine(DEFAULT_RULES).assess(ctx);

    expect(ctx.nearThresholdCount).toBe(3);
    expect(assessment.signals.some((s) => s.rule === 'structuring')).toBe(true);
    expect(assessment.tier).not.toBe('low');
  });
});
