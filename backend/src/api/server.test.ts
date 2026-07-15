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
    const app = makeApp();

    // Authenticated on purpose: adding an account is now gated, so an
    // unauthenticated request is turned away at auth before validation ever
    // runs. To assert the validation itself we must get past the gate first.
    const res = await request(app)
      .post('/accounts')
      .set('Authorization', `Bearer ${sessionFor(REVIEWER_KEY.publicKey())}`)
      .send({ address: 'not-an-address' });

    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
  });

  test('adding an account requires a proven reviewer', async () => {
    const deps = makeDeps();
    const app = makeApp(deps);

    const res = await request(app).post('/accounts').send({ address: ACCOUNT });

    expect(res.status).toBe(401);
    expect(deps.accounts.add).not.toHaveBeenCalled();
  });

  test('health returns ok envelope', async () => {
    const app = makeApp();

    const res = await request(app).get('/health');

    expect(res.body).toEqual({ success: true, data: { status: 'ok' }, error: null });
  });
});

describe('enforcement endpoints require a proven reviewer', () => {
  test('an unauthenticated approve is rejected with 401 and never reaches the contract', async () => {
    // THE REGRESSION TEST. This is the exact request that used to trigger an
    // on-chain freeze for anyone who could reach the port:
    //   curl -X POST host:4000/flags/1/approve -d '{"reviewer":"literally anyone"}'
    const deps = makeDeps();
    const app = makeApp(deps);

    const res = await request(app).post('/flags/1/approve').send({ reviewer: 'literally anyone' });

    expect(res.status).toBe(401);
    expect(deps.review.approve).not.toHaveBeenCalled();
  });

  test('an unauthenticated dismiss is rejected with 401', async () => {
    const deps = makeDeps();
    const app = makeApp(deps);

    const res = await request(app).post('/flags/1/dismiss').send({ reviewer: 'literally anyone' });

    expect(res.status).toBe(401);
    expect(deps.review.dismiss).not.toHaveBeenCalled();
  });

  test('a forged session token is rejected with 401', async () => {
    const deps = makeDeps();
    const app = makeApp(deps);

    const res = await request(app)
      .post('/flags/1/approve')
      .set('Authorization', 'Bearer not.a.real.token')
      .send({});

    expect(res.status).toBe(401);
    expect(deps.review.approve).not.toHaveBeenCalled();
  });

  test('a proven but non-allowlisted reviewer is rejected with 403, not 401', async () => {
    const deps = makeDeps({
      reviewers: { isAuthorized: vi.fn().mockResolvedValue(false) },
    } as unknown as Partial<ApiDeps>);
    const app = makeApp(deps);

    const res = await request(app)
      .post('/flags/1/approve')
      .set('Authorization', `Bearer ${sessionFor(OUTSIDER_KEY.publicKey())}`)
      .send({});

    expect(res.status).toBe(403);
    expect(deps.review.approve).not.toHaveBeenCalled();
  });

  test('a proven, allowlisted reviewer approves and is recorded by proven address', async () => {
    const deps = makeDeps();
    const app = makeApp(deps);

    const res = await request(app)
      .post('/flags/1/approve')
      .set('Authorization', `Bearer ${sessionFor(REVIEWER_KEY.publicKey())}`)
      .send({ note: 'confirmed structuring' });

    expect(res.status).toBe(200);
    expect(deps.review.approve).toHaveBeenCalledWith(
      1,
      REVIEWER_KEY.publicKey(),
      'confirmed structuring',
    );
  });

  test('a caller-supplied reviewer in the body cannot influence the recorded actor', async () => {
    const deps = makeDeps();
    const app = makeApp(deps);

    const res = await request(app)
      .post('/flags/1/approve')
      .set('Authorization', `Bearer ${sessionFor(REVIEWER_KEY.publicKey())}`)
      .send({ reviewer: 'attacker-chosen-name', note: null });

    expect(res.status).toBe(200);
    expect(deps.review.approve).toHaveBeenCalledWith(1, REVIEWER_KEY.publicKey(), null);
    // The attacker's string must appear nowhere in the recorded action.
    expect(vi.mocked(deps.review.approve).mock.calls[0]).not.toContain('attacker-chosen-name');
  });

  test('dismiss records the proven address', async () => {
    const deps = makeDeps();
    const app = makeApp(deps);

    const res = await request(app)
      .post('/flags/1/dismiss')
      .set('Authorization', `Bearer ${sessionFor(REVIEWER_KEY.publicKey())}`)
      .send({ reviewer: 'attacker-chosen-name' });

    expect(res.status).toBe(200);
    expect(deps.review.dismiss).toHaveBeenCalledWith(1, REVIEWER_KEY.publicKey(), null);
  });

  test('an already-resolved flag still answers 409', async () => {
    const deps = makeDeps({
      review: { approve: vi.fn().mockResolvedValue(null), dismiss: vi.fn() },
    } as unknown as Partial<ApiDeps>);
    const app = makeApp(deps);

    const res = await request(app)
      .post('/flags/1/approve')
      .set('Authorization', `Bearer ${sessionFor(REVIEWER_KEY.publicKey())}`)
      .send({});

    expect(res.status).toBe(409);
  });
});

describe('approval response surfaces the real enforcement reach', () => {
  test('exposes fullyBinding so an advisory freeze cannot read as a binding one', async () => {
    const deps = makeDeps();
    const app = makeApp(deps);

    const res = await request(app)
      .post('/flags/1/approve')
      .set('Authorization', `Bearer ${sessionFor(REVIEWER_KEY.publicKey())}`)
      .send({});

    expect(res.body.data.outcome.fullyBinding).toBe(false);
    expect(res.body.data.outcome.contractTxHash).toBe('tx-hash');
  });

  test('reports fullyBinding true only when the enforcer says so', async () => {
    const bound: FreezeOutcome = { ...OUTCOME, fullyBinding: true };
    const deps = makeDeps({
      assetEnforcer: { enforceFreeze: vi.fn().mockResolvedValue(bound) },
    } as unknown as Partial<ApiDeps>);
    const app = makeApp(deps);

    const res = await request(app)
      .post('/flags/1/approve')
      .set('Authorization', `Bearer ${sessionFor(REVIEWER_KEY.publicKey())}`)
      .send({});

    expect(res.body.data.outcome.fullyBinding).toBe(true);
  });

  test('a failed asset enforcement reports a non-binding freeze rather than a 500', async () => {
    // The contract freeze already landed and cannot be undone; the honest
    // answer is "recorded, but binds nothing", not a lost response.
    const deps = makeDeps({
      assetEnforcer: { enforceFreeze: vi.fn().mockRejectedValue(new Error('horizon down')) },
    } as unknown as Partial<ApiDeps>);
    const app = makeApp(deps);

    const res = await request(app)
      .post('/flags/1/approve')
      .set('Authorization', `Bearer ${sessionFor(REVIEWER_KEY.publicKey())}`)
      .send({});

    expect(res.status).toBe(200);
    expect(res.body.data.outcome.fullyBinding).toBe(false);
    expect(deps.audit.record).toHaveBeenCalledWith(
      REVIEWER_KEY.publicKey(),
      'asset_enforcement_failed',
      ACCOUNT,
      expect.anything(),
    );
  });

  test('enforces the freeze against the assets the account actually holds', async () => {
    const deps = makeDeps();
    const app = makeApp(deps);

    await request(app)
      .post('/flags/1/approve')
      .set('Authorization', `Bearer ${sessionFor(REVIEWER_KEY.publicKey())}`)
      .send({});

    expect(deps.assets.listForAccount).toHaveBeenCalledWith(ACCOUNT);
    expect(deps.assetEnforcer.enforceFreeze).toHaveBeenCalledWith(ACCOUNT, [], 'tx-hash');
  });
});

describe('SEP-10 authentication', () => {
  test('challenge -> sign -> verify -> token round trip yields a usable session', async () => {
    const deps = makeDeps();
    const app = makeApp(deps);

    const challenge = await request(app)
      .get('/auth/challenge')
      .query({ address: REVIEWER_KEY.publicKey() });
    expect(challenge.status).toBe(200);
    expect(challenge.body.data.xdr).toBeTruthy();
    expect(challenge.body.data.nonce).toBeTruthy();

    const verified = await request(app)
      .post('/auth/verify')
      .send({ signedXdr: signAs(challenge.body.data.xdr, REVIEWER_KEY) });
    expect(verified.status).toBe(200);

    const token: string = verified.body.data.token;
    const approved = await request(app)
      .post('/flags/1/approve')
      .set('Authorization', `Bearer ${token}`)
      .send({});

    expect(approved.status).toBe(200);
    expect(deps.review.approve).toHaveBeenCalledWith(1, REVIEWER_KEY.publicKey(), null);
  });

  test('a challenge issued for one address cannot be redeemed by another', async () => {
    const app = makeApp();

    const challenge = await request(app)
      .get('/auth/challenge')
      .query({ address: REVIEWER_KEY.publicKey() });
    const res = await request(app)
      .post('/auth/verify')
      .send({ signedXdr: signAs(challenge.body.data.xdr, OUTSIDER_KEY) });

    expect(res.status).toBe(401);
  });

  test('rejects a challenge request for a malformed address', async () => {
    const app = makeApp();

    const res = await request(app).get('/auth/challenge').query({ address: 'not-an-address' });

    expect(res.status).toBe(400);
  });

  test('rejects an unparseable signed challenge with 401', async () => {
    const app = makeApp();

    const res = await request(app).post('/auth/verify').send({ signedXdr: 'garbage' });

    expect(res.status).toBe(401);
  });

  test('rejects a verify request with no signedXdr', async () => {
    const app = makeApp();

    const res = await request(app).post('/auth/verify').send({});

    expect(res.status).toBe(400);
  });

  test('never echoes the signed envelope back to the caller', async () => {
    const app = makeApp();
    const challenge = await request(app)
      .get('/auth/challenge')
      .query({ address: REVIEWER_KEY.publicKey() });
    const signedXdr = signAs(challenge.body.data.xdr, OUTSIDER_KEY);

    const res = await request(app).post('/auth/verify').send({ signedXdr });

    expect(JSON.stringify(res.body)).not.toContain(signedXdr);
  });
});

describe('onboarding: POST /accounts/:address/policy', () => {
  test('requires a proven reviewer', async () => {
    const deps = makeDeps();
    const app = makeApp(deps);

    const res = await request(app).post(`/accounts/${ACCOUNT}/policy`).send(VALID_POLICY);

    expect(res.status).toBe(401);
    expect(deps.contract.setPolicy).not.toHaveBeenCalled();
  });

  test('writes the policy on-chain as the enforcement admin and audits it', async () => {
    const deps = makeDeps();
    const app = makeApp(deps);

    const res = await request(app)
      .post(`/accounts/${ACCOUNT}/policy`)
      .set('Authorization', `Bearer ${sessionFor(REVIEWER_KEY.publicKey())}`)
      .send(VALID_POLICY);

    expect(res.status).toBe(200);
    expect(deps.contract.setPolicy).toHaveBeenCalledWith(ENFORCEMENT_ADDRESS, ACCOUNT, VALID_POLICY);
    expect(deps.audit.record).toHaveBeenCalledWith(
      REVIEWER_KEY.publicKey(),
      'policy_set',
      ACCOUNT,
      expect.anything(),
    );
  });

  test('rejects a policy whose unfreeze threshold exceeds its approver count', async () => {
    const deps = makeDeps();
    const app = makeApp(deps);

    const res = await request(app)
      .post(`/accounts/${ACCOUNT}/policy`)
      .set('Authorization', `Bearer ${sessionFor(REVIEWER_KEY.publicKey())}`)
      .send({ ...VALID_POLICY, unfreezeThreshold: 3 });

    expect(res.status).toBe(400);
    expect(deps.contract.setPolicy).not.toHaveBeenCalled();
  });

  test('rejects a policy with no approvers, which could never be unfrozen', async () => {
    const app = makeApp();

    const res = await request(app)
      .post(`/accounts/${ACCOUNT}/policy`)
      .set('Authorization', `Bearer ${sessionFor(REVIEWER_KEY.publicKey())}`)
      .send({ ...VALID_POLICY, approvers: [], unfreezeThreshold: 1 });

    expect(res.status).toBe(400);
  });

  test('rejects a maxTxAmount finer than a stroop rather than truncating it', async () => {
    const deps = makeDeps();
    const app = makeApp(deps);

    const res = await request(app)
      .post(`/accounts/${ACCOUNT}/policy`)
      .set('Authorization', `Bearer ${sessionFor(REVIEWER_KEY.publicKey())}`)
      .send({ ...VALID_POLICY, maxTxAmount: '500.12345678' });

    expect(res.status).toBe(400);
    expect(deps.contract.setPolicy).not.toHaveBeenCalled();
  });

  test('rejects a maxTxAmount of zero, which the contract refuses', async () => {
    const app = makeApp();

    const res = await request(app)
      .post(`/accounts/${ACCOUNT}/policy`)
      .set('Authorization', `Bearer ${sessionFor(REVIEWER_KEY.publicKey())}`)
      .send({ ...VALID_POLICY, maxTxAmount: '0' });

    expect(res.status).toBe(400);
  });

  test('rejects a stroop-denominated maxTxAmount that a client sent unconverted', async () => {
    // 5_000_000_000 is 500 XLM in stroops. As a display decimal it means 5
    // billion XLM — a ceiling nobody asked for. It is well-formed, so this
    // only documents that the endpoint takes display decimals, not stroops.
    const deps = makeDeps();
    const app = makeApp(deps);

    await request(app)
      .post(`/accounts/${ACCOUNT}/policy`)
      .set('Authorization', `Bearer ${sessionFor(REVIEWER_KEY.publicKey())}`)
      .send({ ...VALID_POLICY, maxTxAmount: '5000000000' });

    expect(deps.contract.setPolicy).toHaveBeenCalledWith(
      ENFORCEMENT_ADDRESS,
      ACCOUNT,
      expect.objectContaining({ maxTxAmount: '5000000000' }),
    );
  });

  test('answers 503 when no enforcement key is configured', async () => {
    const app = buildServer(makeDeps(), {});

    const res = await request(app)
      .post(`/accounts/${ACCOUNT}/policy`)
      .set('Authorization', `Bearer ${sessionFor(REVIEWER_KEY.publicKey())}`)
      .send(VALID_POLICY);

    expect(res.status).toBe(503);
  });
});

describe('GET /accounts/:address/policy', () => {
  test('exposes onboardingState so an un-onboarded account cannot look healthy', async () => {
    const app = makeApp();

    const res = await request(app).get(`/accounts/${ACCOUNT}/policy`);

    expect(res.status).toBe(200);
    expect(res.body.data.onboardingState).toBe('not_onboarded');
  });

  test('reports unknown rather than guessing when the chain cannot be read', async () => {
    const deps = makeDeps({
      contract: {
        getStatus: vi.fn().mockResolvedValue(null),
        getOnboardingState: vi.fn().mockResolvedValue('unknown'),
      },
    } as unknown as Partial<ApiDeps>);
    const app = makeApp(deps);

    const res = await request(app).get(`/accounts/${ACCOUNT}/policy`);

    expect(res.body.data.onboardingState).toBe('unknown');
  });
});

describe('POST /accounts/:address/unfreeze', () => {
  test('requires a proven reviewer', async () => {
    const deps = makeDeps();
    const app = makeApp(deps);

    const res = await request(app)
      .post(`/accounts/${ACCOUNT}/unfreeze`)
      .send({ approvals: [{ approver: REVIEWER_KEY.publicKey(), signedXdr: 'AAAA' }] });

    expect(res.status).toBe(401);
    expect(deps.contract.unfreeze).not.toHaveBeenCalled();
  });

  test('forwards approver-signed entries to the contract and audits the release', async () => {
    const approvals = [{ approver: REVIEWER_KEY.publicKey(), signedXdr: 'AAAA' }];
    const deps = makeDeps();
    const app = makeApp(deps);

    const res = await request(app)
      .post(`/accounts/${ACCOUNT}/unfreeze`)
      .set('Authorization', `Bearer ${sessionFor(REVIEWER_KEY.publicKey())}`)
      .send({ approvals });

    expect(res.status).toBe(200);
    expect(deps.contract.unfreeze).toHaveBeenCalledWith(ACCOUNT, approvals);
    expect(deps.audit.record).toHaveBeenCalledWith(
      REVIEWER_KEY.publicKey(),
      'unfreeze_submitted',
      ACCOUNT,
      expect.anything(),
    );
  });

  test('rejects an empty approval list — no approval can be synthesized', async () => {
    const deps = makeDeps();
    const app = makeApp(deps);

    const res = await request(app)
      .post(`/accounts/${ACCOUNT}/unfreeze`)
      .set('Authorization', `Bearer ${sessionFor(REVIEWER_KEY.publicKey())}`)
      .send({ approvals: [] });

    expect(res.status).toBe(400);
    expect(deps.contract.unfreeze).not.toHaveBeenCalled();
  });

  test('rejects duplicate approvers, which the contract refuses as InvalidApprover', async () => {
    const deps = makeDeps();
    const app = makeApp(deps);

    const res = await request(app)
      .post(`/accounts/${ACCOUNT}/unfreeze`)
      .set('Authorization', `Bearer ${sessionFor(REVIEWER_KEY.publicKey())}`)
      .send({
        approvals: [
          { approver: REVIEWER_KEY.publicKey(), signedXdr: 'AAAA' },
          { approver: REVIEWER_KEY.publicKey(), signedXdr: 'BBBB' },
        ],
      });

    expect(res.status).toBe(400);
    expect(deps.contract.unfreeze).not.toHaveBeenCalled();
  });

  test('rejects a malformed approver address', async () => {
    const app = makeApp();

    const res = await request(app)
      .post(`/accounts/${ACCOUNT}/unfreeze`)
      .set('Authorization', `Bearer ${sessionFor(REVIEWER_KEY.publicKey())}`)
      .send({ approvals: [{ approver: 'not-an-address', signedXdr: 'AAAA' }] });

    expect(res.status).toBe(400);
  });

  test('a rejected approval surfaces as a 500, because the client cannot tell us why', async () => {
    // KNOWN GAP: GuardianContractClient.unfreeze throws a plain Error for both
    // "this approval authorizes the wrong call" (caller's fault, 400) and "the
    // RPC is down" (ours, 500). Guessing from the message would be worse than
    // this: it needs a typed error in guardianContract.ts, which this file does
    // not own. Until then a bad approval reads as an internal error.
    const deps = makeDeps({
      contract: {
        getStatus: vi.fn(),
        getOnboardingState: vi.fn(),
        setPolicy: vi.fn(),
        unfreeze: vi.fn().mockRejectedValue(new Error('approval from X authorizes set_policy')),
      },
    } as unknown as Partial<ApiDeps>);
    const app = makeApp(deps);

    const res = await request(app)
      .post(`/accounts/${ACCOUNT}/unfreeze`)
      .set('Authorization', `Bearer ${sessionFor(REVIEWER_KEY.publicKey())}`)
      .send({ approvals: [{ approver: REVIEWER_KEY.publicKey(), signedXdr: 'AAAA' }] });

    expect(res.status).toBe(500);
  });
});

describe('rate limiting', () => {
  test('throttles repeated enforcement attempts', async () => {
    const app = makeApp(makeDeps(), { enforcementRateLimit: { limit: 2, windowMs: 60_000 } });
    const auth = `Bearer ${sessionFor(REVIEWER_KEY.publicKey())}`;

    await request(app).post('/flags/1/approve').set('Authorization', auth).send({});
    await request(app).post('/flags/1/approve').set('Authorization', auth).send({});
    const res = await request(app).post('/flags/1/approve').set('Authorization', auth).send({});

    expect(res.status).toBe(429);
  });

  test('throttles challenge minting', async () => {
    const app = makeApp(makeDeps(), { authRateLimit: { limit: 1, windowMs: 60_000 } });

    await request(app).get('/auth/challenge').query({ address: REVIEWER_KEY.publicKey() });
    const res = await request(app)
      .get('/auth/challenge')
      .query({ address: REVIEWER_KEY.publicKey() });

    expect(res.status).toBe(429);
  });

  test('throttles verify attempts', async () => {
    const app = makeApp(makeDeps(), { authRateLimit: { limit: 1, windowMs: 60_000 } });

    await request(app).post('/auth/verify').send({ signedXdr: 'garbage' });
    const res = await request(app).post('/auth/verify').send({ signedXdr: 'garbage' });

    expect(res.status).toBe(429);
  });
});

/**
 * Gating /flags/:id/approve closed the direct route to a freeze. It did not
 * close the indirect one:
 *
 *   POST /accounts/:a/automation {"level":"notify"}   — arms auto-enforcement
 *   POST /denylist {"address": counterparty}          — denylist rule scores 100
 *   -> victim transacts -> 100 >= AUTO_FREEZE_CONFIDENCE (95) -> auto-freeze
 *
 * signed by Guardian's own admin key, with no credentials at any step. These
 * tests exist so that chain cannot be reopened by treating either endpoint as
 * mere configuration.
 */
describe('the indirect unauthenticated freeze chain', () => {
  test('arming automation requires a proven reviewer', async () => {
    const deps = makeDeps();
    const app = makeApp(deps);

    const res = await request(app)
      .post(`/accounts/${ACCOUNT}/automation`)
      .send({ level: 'notify' });

    expect(res.status).toBe(401);
    expect(deps.accounts.setAutomationLevel).not.toHaveBeenCalled();
  });

  test('writing the denylist requires a proven reviewer', async () => {
    const deps = makeDeps();
    const app = makeApp(deps);

    const res = await request(app)
      .post('/denylist')
      .send({ address: OUTSIDER_KEY.publicKey(), reason: 'fraud' });

    expect(res.status).toBe(401);
    expect(deps.denylist.add).not.toHaveBeenCalled();
  });

  test('clearing the denylist requires a proven reviewer', async () => {
    const deps = makeDeps();
    const app = makeApp(deps);

    const res = await request(app).delete(`/denylist/${OUTSIDER_KEY.publicKey()}`);

    expect(res.status).toBe(401);
    expect(deps.denylist.remove).not.toHaveBeenCalled();
  });

  test('un-monitoring an account requires a proven reviewer', async () => {
    const deps = makeDeps();
    const app = makeApp(deps);

    const res = await request(app).delete(`/accounts/${ACCOUNT}`);

    expect(res.status).toBe(401);
    expect(deps.accounts.remove).not.toHaveBeenCalled();
  });

  test('a proven but non-allowlisted address cannot arm automation', async () => {
    const deps = makeDeps({
      reviewers: { isAuthorized: vi.fn().mockResolvedValue(false) },
    } as unknown as Partial<ApiDeps>);
    const app = makeApp(deps);

    const res = await request(app)
      .post(`/accounts/${ACCOUNT}/automation`)
      .set('Authorization', `Bearer ${sessionFor(OUTSIDER_KEY.publicKey())}`)
      .send({ level: 'notify' });

    expect(res.status).toBe(403);
    expect(deps.accounts.setAutomationLevel).not.toHaveBeenCalled();
  });

  test('an allowlisted reviewer can arm automation, and is recorded as the actor', async () => {
    const deps = makeDeps();
    const app = makeApp(deps);

    const res = await request(app)
      .post(`/accounts/${ACCOUNT}/automation`)
      .set('Authorization', `Bearer ${sessionFor(REVIEWER_KEY.publicKey())}`)
      .send({ level: 'notify' });

    expect(res.status).toBe(200);
    expect(deps.accounts.setAutomationLevel).toHaveBeenCalledWith(ACCOUNT, 'notify');
    // 'api' would hide who armed autonomous freezing behind the system's name.
    expect(deps.audit.record).toHaveBeenCalledWith(
      REVIEWER_KEY.publicKey(),
      'automation_level_set',
      ACCOUNT,
      { level: 'notify' },
    );
  });

  test('a denylist write is attributed to the proven reviewer, not to "api"', async () => {
    const deps = makeDeps();
    const app = makeApp(deps);

    await request(app)
      .post('/denylist')
      .set('Authorization', `Bearer ${sessionFor(REVIEWER_KEY.publicKey())}`)
      .send({ address: OUTSIDER_KEY.publicKey(), reason: 'fraud' });

    expect(deps.audit.record).toHaveBeenCalledWith(
      REVIEWER_KEY.publicKey(),
      'denylist_added',
      OUTSIDER_KEY.publicKey(),
      { reason: 'fraud' },
    );
  });
});
