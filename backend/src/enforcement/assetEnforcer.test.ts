import { describe, expect, test } from 'vitest';
import {
  Account,
  Keypair,
  Networks,
  type Operation,
  type Transaction,
  type TransactionSource,
} from '@stellar/stellar-sdk';
import {
  AssetEnforcer,
  NATIVE_ASSET,
  type IssuerAccountFlags,
  type IssuerKeyProvider,
  type StellarNetwork,
} from './assetEnforcer.js';
import type { ProtectedAsset } from '../types.js';

const ALICE = 'GDOZTGU25B6RPIEN7E36SI6FTOIF77TS5OY7J7FSYKMOMBNORGV72KJL';
const CONTRACT_TX = 'contract-tx-hash';

/** Issuer identities are generated per-test: no secret is ever hardcoded. */
function issuer(): { public: string; secret: string } {
  const kp = Keypair.random();
  return { public: kp.publicKey(), secret: kp.secret() };
}

function asset(issuerPublic: string, code = 'USDC'): ProtectedAsset {
  // `scope` here is the config-declared claim; the enforcer must verify it,
  // never trust it. Declaring 'binding' proves resolveScope does its own work.
  return { code, issuer: issuerPublic, scope: 'binding' };
}

class FakeKeyProvider implements IssuerKeyProvider {
  private readonly keys = new Map<string, string>();

  add(issuerPublic: string, secret: string): this {
    this.keys.set(issuerPublic, secret);
    return this;
  }

  keyFor(issuerPublic: string): string | undefined {
    return this.keys.get(issuerPublic);
  }
}

class FakeNetwork implements StellarNetwork {
  private readonly revocable = new Map<string, boolean>();
  private readonly flagFailures = new Set<string>();
  private readonly submitFailures = new Set<string>();
  submitted: Transaction[] = [];
  private nextHash = 1;

  setAuthRevocable(issuerPublic: string, value: boolean): this {
    this.revocable.set(issuerPublic, value);
    return this;
  }

  failFlagLookup(issuerPublic: string): this {
    this.flagFailures.add(issuerPublic);
    return this;
  }

  failSubmitFor(issuerPublic: string): this {
    this.submitFailures.add(issuerPublic);
    return this;
  }

  async accountFlags(accountId: string): Promise<IssuerAccountFlags> {
    if (this.flagFailures.has(accountId)) throw new Error('horizon 503');
    const value = this.revocable.get(accountId);
    if (value === undefined) throw new Error(`account ${accountId} not found`);
    return { authRevocable: value };
  }

  async loadAccount(accountId: string): Promise<TransactionSource> {
    return new Account(accountId, '1');
  }

  async submit(tx: Transaction): Promise<string> {
    if (this.submitFailures.has(tx.source)) throw new Error('tx failed on-chain');
    this.submitted.push(tx);
    const hash = `revoke-tx-${this.nextHash}`;
    this.nextHash += 1;
    return hash;
  }
}

function makeEnforcer(network: FakeNetwork, keys: FakeKeyProvider): AssetEnforcer {
  return new AssetEnforcer({ network, keys, networkPassphrase: Networks.TESTNET });
}

describe('AssetEnforcer.resolveScope', () => {
  test('native XLM is advisory: it has no issuer and can never be revoked', async () => {
    const network = new FakeNetwork();
    const enforcer = makeEnforcer(network, new FakeKeyProvider());

    expect(await enforcer.resolveScope(NATIVE_ASSET)).toBe('advisory');
  });

  test('native XLM stays advisory even if declared binding in config', async () => {
    const network = new FakeNetwork();
    const enforcer = makeEnforcer(network, new FakeKeyProvider());

    const declaredBindingNative: ProtectedAsset = { code: 'XLM', issuer: 'native', scope: 'binding' };

    expect(await enforcer.resolveScope(declaredBindingNative)).toBe('advisory');
  });

  test('issuer without AUTH_REVOCABLE is advisory even when Guardian holds the key', async () => {
    const iss = issuer();
    const network = new FakeNetwork().setAuthRevocable(iss.public, false);
    const keys = new FakeKeyProvider().add(iss.public, iss.secret);

    expect(await makeEnforcer(network, keys).resolveScope(asset(iss.public))).toBe('advisory');
  });

  test('issuer with AUTH_REVOCABLE but no signing key is advisory', async () => {
    const iss = issuer();
    const network = new FakeNetwork().setAuthRevocable(iss.public, true);

    expect(await makeEnforcer(network, new FakeKeyProvider()).resolveScope(asset(iss.public))).toBe(
      'advisory',
    );
  });

  test('issuer with both a key and AUTH_REVOCABLE is binding', async () => {
    const iss = issuer();
    const network = new FakeNetwork().setAuthRevocable(iss.public, true);
    const keys = new FakeKeyProvider().add(iss.public, iss.secret);

    expect(await makeEnforcer(network, keys).resolveScope(asset(iss.public))).toBe('binding');
  });

  test('an unknown issuer address is advisory, not an exception', async () => {
    const network = new FakeNetwork();
    const keys = new FakeKeyProvider();
    const bogus: ProtectedAsset = { code: 'FAKE', issuer: 'not-an-address', scope: 'binding' };

    expect(await makeEnforcer(network, keys).resolveScope(bogus)).toBe('advisory');
  });

  test('an unverifiable issuer is advisory: we never claim binding we cannot prove', async () => {
    const iss = issuer();
    const network = new FakeNetwork().setAuthRevocable(iss.public, true).failFlagLookup(iss.public);
    const keys = new FakeKeyProvider().add(iss.public, iss.secret);

    expect(await makeEnforcer(network, keys).resolveScope(asset(iss.public))).toBe('advisory');
  });
});

describe('AssetEnforcer.revokeTrustline', () => {
  test('advisory asset submits nothing and reports a null tx hash', async () => {
    const network = new FakeNetwork();
    const enforcer = makeEnforcer(network, new FakeKeyProvider());

    const result = await enforcer.revokeTrustline(ALICE, NATIVE_ASSET);

    expect(result.scope).toBe('advisory');
    expect(result.txHash).toBeNull();
    expect(result.error).toBeNull();
    expect(network.submitted).toHaveLength(0);
  });

  test('binding asset submits SetTrustLineFlags clearing AUTHORIZED, signed by the issuer', async () => {
    const iss = issuer();
    const network = new FakeNetwork().setAuthRevocable(iss.public, true);
    const keys = new FakeKeyProvider().add(iss.public, iss.secret);

    const result = await makeEnforcer(network, keys).revokeTrustline(ALICE, asset(iss.public));

    expect(result.scope).toBe('binding');
    expect(result.txHash).toBe('revoke-tx-1');
    expect(result.error).toBeNull();

    expect(network.submitted).toHaveLength(1);
    const tx = network.submitted[0] as Transaction;
    expect(tx.source).toBe(iss.public);
    expect(tx.signatures).toHaveLength(1);

    const op = tx.operations[0] as Operation.SetTrustLineFlags;
    expect(op.type).toBe('setTrustLineFlags');
    expect(op.trustor).toBe(ALICE);
    expect(op.asset.getCode()).toBe('USDC');
    expect(op.asset.getIssuer()).toBe(iss.public);
    // The whole point: AUTHORIZED must be cleared, not set.
    expect(op.flags?.authorized).toBe(false);
  });

  test('a failed submission is captured as an error, never as a success', async () => {
    const iss = issuer();
    const network = new FakeNetwork().setAuthRevocable(iss.public, true).failSubmitFor(iss.public);
    const keys = new FakeKeyProvider().add(iss.public, iss.secret);

    const result = await makeEnforcer(network, keys).revokeTrustline(ALICE, asset(iss.public));

    expect(result.txHash).toBeNull();
    expect(result.error).toContain('tx failed on-chain');
  });

  test('an unverifiable issuer records why it could not bind', async () => {
    const iss = issuer();
    const network = new FakeNetwork().failFlagLookup(iss.public);
    const keys = new FakeKeyProvider().add(iss.public, iss.secret);

    const result = await makeEnforcer(network, keys).revokeTrustline(ALICE, asset(iss.public));

    expect(result.scope).toBe('advisory');
    expect(result.txHash).toBeNull();
    expect(result.error).toContain('horizon 503');
  });
});

describe('AssetEnforcer.enforceFreeze', () => {
  test('fullyBinding is true only when every asset was actually bound', async () => {
    const a = issuer();
    const b = issuer();
    const network = new FakeNetwork().setAuthRevocable(a.public, true).setAuthRevocable(b.public, true);
    const keys = new FakeKeyProvider().add(a.public, a.secret).add(b.public, b.secret);

    const outcome = await makeEnforcer(network, keys).enforceFreeze(
      ALICE,
      [asset(a.public, 'USDC'), asset(b.public, 'EURC')],
      CONTRACT_TX,
    );

    expect(outcome.contractTxHash).toBe(CONTRACT_TX);
    expect(outcome.fullyBinding).toBe(true);
    expect(outcome.assetResults).toHaveLength(2);
    expect(outcome.assetResults.every((r) => r.txHash !== null)).toBe(true);
  });

  test('fullyBinding is false when any asset is only advisory', async () => {
    const a = issuer();
    const network = new FakeNetwork().setAuthRevocable(a.public, true);
    const keys = new FakeKeyProvider().add(a.public, a.secret);

    const outcome = await makeEnforcer(network, keys).enforceFreeze(
      ALICE,
      [asset(a.public), NATIVE_ASSET],
      CONTRACT_TX,
    );

    expect(outcome.fullyBinding).toBe(false);
    expect(outcome.assetResults[1]?.scope).toBe('advisory');
  });

  test('fullyBinding is false when a binding asset errors during submission', async () => {
    const a = issuer();
    const network = new FakeNetwork().setAuthRevocable(a.public, true).failSubmitFor(a.public);
    const keys = new FakeKeyProvider().add(a.public, a.secret);

    const outcome = await makeEnforcer(network, keys).enforceFreeze(ALICE, [asset(a.public)], CONTRACT_TX);

    expect(outcome.fullyBinding).toBe(false);
    expect(outcome.assetResults[0]?.error).not.toBeNull();
  });

  test('an empty asset list is never reported as a binding freeze', async () => {
    const enforcer = makeEnforcer(new FakeNetwork(), new FakeKeyProvider());

    const outcome = await enforcer.enforceFreeze(ALICE, [], CONTRACT_TX);

    expect(outcome.assetResults).toHaveLength(0);
    // Nothing was bound, so nothing was stopped. `[].every()` is true — the
    // implementation must not let that vacuous truth read as enforcement.
    expect(outcome.fullyBinding).toBe(false);
  });

  test('one asset failing does not prevent the others from being attempted', async () => {
    const bad = issuer();
    const good = issuer();
    const network = new FakeNetwork()
      .setAuthRevocable(bad.public, true)
      .failSubmitFor(bad.public)
      .setAuthRevocable(good.public, true);
    const keys = new FakeKeyProvider().add(bad.public, bad.secret).add(good.public, good.secret);

    const outcome = await makeEnforcer(network, keys).enforceFreeze(
      ALICE,
      [asset(bad.public, 'BAD'), asset(good.public, 'GOOD')],
      CONTRACT_TX,
    );

    expect(outcome.assetResults).toHaveLength(2);
    expect(outcome.assetResults[0]?.error).not.toBeNull();
    expect(outcome.assetResults[1]?.txHash).toBe('revoke-tx-1');
    expect(outcome.fullyBinding).toBe(false);
  });

  test('results are returned in the order the assets were given', async () => {
    const a = issuer();
    const network = new FakeNetwork().setAuthRevocable(a.public, true);
    const keys = new FakeKeyProvider().add(a.public, a.secret);

    const outcome = await makeEnforcer(network, keys).enforceFreeze(
      ALICE,
      [NATIVE_ASSET, asset(a.public, 'USDC')],
      CONTRACT_TX,
    );

    expect(outcome.assetResults[0]?.asset.code).toBe('XLM');
    expect(outcome.assetResults[1]?.asset.code).toBe('USDC');
  });
});
