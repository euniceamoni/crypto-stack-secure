import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import pg from 'pg';
import { migrate } from '../db/migrate.js';
import { AccountsRepo } from '../db/repositories/accounts.js';
import { AuditRepo } from '../db/repositories/audit.js';
import { CursorRepo } from '../db/repositories/cursor.js';
import { PolicyStateRepo } from '../db/repositories/policyState.js';
import { GuardianEventsListener, type GuardianEvent, type PolicySource } from './guardianEvents.js';
import type { GuardianPolicy } from '../types.js';

const TEST_DB_URL =
  process.env.TEST_DATABASE_URL ?? 'postgres://guardian@localhost:5433/guardian_test';

const ALICE = 'GDOZTGU25B6RPIEN7E36SI6FTOIF77TS5OY7J7FSYKMOMBNORGV72KJL';
const BOB = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';

/** Amounts are display decimals here, never stroops — see GuardianPolicy. */
const ALICE_POLICY: GuardianPolicy = {
  maxTxAmount: '500.0000000',
  allowlistMode: false,
  allowedCounterparties: [],
  approvers: [BOB],
  unfreezeThreshold: 1,
};

class FakePolicySource implements PolicySource {
  policies = new Map<string, GuardianPolicy>();
  /** Set to simulate an unreachable RPC, which must not be mistaken for "no policy". */
  failure: Error | null = null;

  async getPolicy(account: string): Promise<GuardianPolicy | null> {
    if (this.failure) throw this.failure;
    return this.policies.get(account) ?? null;
  }
}

function policySourceWith(policy: GuardianPolicy | null): FakePolicySource {
  const source = new FakePolicySource();
  if (policy) source.policies.set(ALICE, policy);
  return source;
}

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
    const listener = new GuardianEventsListener({
      policyState,
      audit,
      cursors,
      client,
      policySource: policySourceWith(ALICE_POLICY),
    });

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
    const listener = new GuardianEventsListener({
      policyState,
      audit,
      cursors,
      client,
      policySource: policySourceWith(ALICE_POLICY),
    });
    await listener.tick();

    client.events = [
      { id: 'evt-2', type: 'account_unfrozen', account: ALICE, data: ['GAPPROVER'], ledger: 5001 },
    ];
    await listener.tick();

    expect((await policyState.get(ALICE))?.status).toBe('active');
  });

  test('policy_set event stores the actual on-chain policy, not just a timestamp', async () => {
    const client = new FakeEventsClient();
    client.events = [
      { id: 'evt-1', type: 'policy_set', account: ALICE, data: ALICE, ledger: 4999 },
    ];
    const listener = new GuardianEventsListener({
      policyState,
      audit,
      cursors,
      client,
      policySource: policySourceWith(ALICE_POLICY),
    });

    await listener.tick();

    // The mirror previously recorded only synced_at, leaving max_tx_amount NULL
    // forever. That silently disabled structuring detection, which returns early
    // when policyMaxAmount is null — the rule could never fire in production.
    const state = await policyState.get(ALICE);
    expect(state?.maxTxAmount).toBe('500.0000000');
    expect(state?.approvers).toEqual([BOB]);
    expect(state?.unfreezeThreshold).toBe(1);
    expect(state?.allowlistMode).toBe(false);
    expect(state?.status).toBe('active');
    expect(state?.syncedAt).toBeInstanceOf(Date);
  });

  test('an unreadable policy is not recorded as synced', async () => {
    const client = new FakeEventsClient();
    client.events = [
      { id: 'evt-1', type: 'policy_set', account: ALICE, data: ALICE, ledger: 4999 },
    ];
    const source = policySourceWith(null);
    source.failure = new Error('soroban rpc unreachable');
    const listener = new GuardianEventsListener({
      policyState,
      audit,
      cursors,
      client,
      policySource: source,
    });

    await listener.tick();

    // synced_at asserts "this mirror reflects the chain". Setting it after a
    // failed fetch is a lie that reads as freshness — the precise failure the
    // schema's verified_at column was designed to avoid elsewhere.
    expect(await policyState.get(ALICE)).toBeNull();
  });

  test('a failed policy fetch is recorded rather than swallowed', async () => {
    const client = new FakeEventsClient();
    client.events = [
      { id: 'evt-1', type: 'policy_set', account: ALICE, data: ALICE, ledger: 4999 },
    ];
    const source = policySourceWith(null);
    source.failure = new Error('soroban rpc unreachable');
    const listener = new GuardianEventsListener({
      policyState,
      audit,
      cursors,
      client,
      policySource: source,
    });

    await listener.tick();

    const actions = (await audit.list(10)).map((e) => e.action);
    expect(actions).toContain('policy_sync_failed');
  });

  test('a policy fetch failure does not stall the cursor or drop later events', async () => {
    const client = new FakeEventsClient();
    client.events = [
      { id: 'evt-1', type: 'policy_set', account: ALICE, data: ALICE, ledger: 4999 },
      { id: 'evt-2', type: 'account_frozen', account: ALICE, data: 'x', ledger: 5000 },
    ];
    const source = policySourceWith(null);
    source.failure = new Error('soroban rpc unreachable');
    const listener = new GuardianEventsListener({
      policyState,
      audit,
      cursors,
      client,
      policySource: source,
    });

    await listener.tick();

    // Detection fails open: one unreadable policy must not block the freeze
    // event behind it in the same batch.
    expect((await policyState.get(ALICE))?.status).toBe('frozen');
    expect(await cursors.get('guardian-events')).toBe('evt-2');
  });

  test('persists the page cursor even when a page contains no events', async () => {
    const client = {
      async fetchEvents(_cursor: string | null) {
        return { events: [], cursor: 'page-cursor-2' };
      },
    };
    const listener = new GuardianEventsListener({
      policyState,
      audit,
      cursors,
      client,
      policySource: policySourceWith(ALICE_POLICY),
    });

    await listener.tick();

    expect(await cursors.get('guardian-events')).toBe('page-cursor-2');
  });

  test('advances cursor so events are not reprocessed', async () => {
    const client = new FakeEventsClient();
    client.events = [frozenEvent('evt-1')];
    const listener = new GuardianEventsListener({
      policyState,
      audit,
      cursors,
      client,
      policySource: policySourceWith(ALICE_POLICY),
    });

    await listener.tick();
    await listener.tick();

    expect(await cursors.get('guardian-events')).toBe('evt-1');
    // audit has exactly one frozen entry despite two ticks returning same batch
    const entries = await audit.list(10);
    expect(entries.filter((e) => e.action === 'account_frozen')).toHaveLength(1);
  });
});
