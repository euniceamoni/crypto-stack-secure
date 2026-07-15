import { describe, expect, test, vi } from 'vitest';
import request from 'supertest';
import {
  FeeBumpTransaction,
  Keypair,
  Networks,
  Transaction,
  TransactionBuilder,
} from '@stellar/stellar-sdk';
import { Sep10Service, InMemoryNonceStore } from '../auth/sep10.js';
import { HmacSessionTokens } from '../auth/token.js';
import type { Flag, FreezeOutcome, GuardianPolicy } from '../types.js';
import { buildServer, type ApiDeps, type ApiOptions } from './server.js';

// Generated per run: a signing key must never be committed, not even a test one.
const SERVER_KEY = Keypair.random();
const REVIEWER_KEY = Keypair.random();
const OUTSIDER_KEY = Keypair.random();
const ACCOUNT = Keypair.random().publicKey();
const ENFORCEMENT_ADDRESS = Keypair.random().publicKey();

const HOME_DOMAIN = 'guardian.test';
const SESSION_SECRET = 'test-session-signing-secret';

const tokens = new HmacSessionTokens(SESSION_SECRET);

function makeSep10(): Sep10Service {
  return new Sep10Service({
    serverKeypair: SERVER_KEY,
    networkPassphrase: Networks.TESTNET,
    homeDomain: HOME_DOMAIN,
    webAuthDomain: HOME_DOMAIN,
    nonceStore: new InMemoryNonceStore(),
  });
}

/** A live session token for `address`, as /auth/verify would have issued. */
function sessionFor(address: string): string {
  const issuedAt = new Date();
  return tokens.issue({
    address,
    issuedAt,
    expiresAt: new Date(issuedAt.getTime() + 60_000),
  });
}

/** Sign a challenge as a wallet would (Freighter signs the raw envelope). */
function signAs(challengeXdr: string, keypair: Keypair): string {
  const tx = TransactionBuilder.fromXDR(challengeXdr, Networks.TESTNET);
  if (tx instanceof FeeBumpTransaction) throw new Error('challenge must not be a fee-bump');
  (tx as Transaction).sign(keypair);
  return tx.toEnvelope().toXDR('base64');
}

const FLAG: Flag = {
  id: 1,
  account: ACCOUNT,
  txHash: 'abc',
  score: 90,
  tier: 'high',
  reasons: [],
  status: 'approved',
  createdAt: new Date(),
  resolvedAt: new Date(),
  resolvedBy: REVIEWER_KEY.publicKey(),
  resolutionNote: null,
};

const OUTCOME: FreezeOutcome = {
  contractTxHash: 'tx-hash',
  assetResults: [],
  fullyBinding: false,
};

const VALID_POLICY: GuardianPolicy = {
  maxTxAmount: '500.0000000',
  allowlistMode: false,
  allowedCounterparties: [],
  approvers: [REVIEWER_KEY.publicKey(), OUTSIDER_KEY.publicKey()],
  unfreezeThreshold: 2,
};

function makeDeps(overrides: Partial<ApiDeps> = {}): ApiDeps {
  return {
    accounts: {
      list: vi.fn().mockResolvedValue([]),
      get: vi.fn(),
      add: vi.fn(),
      remove: vi.fn(),
      setAutomationLevel: vi.fn(),
    },
    transactions: { recentForAccount: vi.fn().mockResolvedValue([]) },
    flags: { listByStatus: vi.fn().mockResolvedValue([]) },
    audit: { list: vi.fn().mockResolvedValue([]), record: vi.fn() },
    denylist: { add: vi.fn(), remove: vi.fn() },
    policyState: { get: vi.fn().mockResolvedValue(null) },
    review: {
      approve: vi.fn().mockResolvedValue({ flag: FLAG, onChainTx: 'tx-hash' }),
      dismiss: vi.fn().mockResolvedValue(FLAG),
    },
    contract: {
      getStatus: vi.fn().mockResolvedValue(null),
      getOnboardingState: vi.fn().mockResolvedValue('not_onboarded'),
      setPolicy: vi.fn().mockResolvedValue('policy-tx'),
      unfreeze: vi.fn().mockResolvedValue('unfreeze-tx'),
    },
    reviewers: { isAuthorized: vi.fn().mockResolvedValue(true) },
    assets: { listForAccount: vi.fn().mockResolvedValue([]) },
    assetEnforcer: { enforceFreeze: vi.fn().mockResolvedValue(OUTCOME) },
    sep10: makeSep10(),
    tokens,
    ...overrides,
  } as unknown as ApiDeps;
}

function makeApp(deps: ApiDeps = makeDeps(), options: ApiOptions = {}) {
  return buildServer(deps, { enforcementAddress: ENFORCEMENT_ADDRESS, ...options });
}

describe('CORS', () => {
  test('allows the configured dashboard origin', async () => {
    const app = makeApp(makeDeps(), { corsOrigin: 'http://localhost:3100' });

    const res = await request(app).get('/accounts').set('Origin', 'http://localhost:3100');

    expect(res.headers['access-control-allow-origin']).toBe('http://localhost:3100');
  });

  test('answers preflight OPTIONS with allowed methods', async () => {
    const app = makeApp(makeDeps(), { corsOrigin: 'http://localhost:3100' });

    const res = await request(app)
      .options('/flags/1/approve')
      .set('Origin', 'http://localhost:3100')
      .set('Access-Control-Request-Method', 'POST');

    expect(res.status).toBe(204);
    expect(res.headers['access-control-allow-methods']).toContain('POST');
  });

  test('permits the Authorization header so the dashboard can send a session token', async () => {
    const app = makeApp(makeDeps(), { corsOrigin: 'http://localhost:3100' });

    const res = await request(app)
      .options('/flags/1/approve')
      .set('Origin', 'http://localhost:3100')
      .set('Access-Control-Request-Method', 'POST');

    expect(res.headers['access-control-allow-headers']).toContain('Authorization');
  });

  test('does not reflect a disallowed origin', async () => {
    const app = makeApp(makeDeps(), { corsOrigin: 'http://localhost:3100' });

    const res = await request(app).get('/accounts').set('Origin', 'http://evil.example');

    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });
});

describe('validation', () => {
  test('rejects a malformed account address', async () => {
    const app = buildServer(makeDeps());

    const res = await request(app).post('/accounts').send({ address: 'not-an-address' });

    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
  });

  test('health returns ok envelope', async () => {
    const app = buildServer(makeDeps());

    const res = await request(app).get('/health');

    expect(res.body).toEqual({ success: true, data: { status: 'ok' }, error: null });
  });
});
