import { describe, expect, test, beforeEach, afterEach, vi } from 'vitest';
import {
  FeeBumpTransaction,
  Keypair,
  Networks,
  Transaction,
  TransactionBuilder,
  xdr,
} from '@stellar/stellar-sdk';
import {
  Sep10Service,
  Sep10VerificationError,
  InMemoryNonceStore,
  type Sep10Config,
} from './sep10.js';

// Generated per run: a signing key must never be committed, not even a test one.
const SERVER = Keypair.random();
const HOME_DOMAIN = 'guardian.test';

function makeService(overrides: Partial<Sep10Config> = {}): Sep10Service {
  return new Sep10Service({
    serverKeypair: SERVER,
    networkPassphrase: Networks.TESTNET,
    homeDomain: HOME_DOMAIN,
    webAuthDomain: HOME_DOMAIN,
    nonceStore: new InMemoryNonceStore(),
    ...overrides,
  });
}

/** Parse a challenge back into a plain Transaction (never a fee-bump). */
function parse(challengeXdr: string): Transaction {
  const tx = TransactionBuilder.fromXDR(challengeXdr, Networks.TESTNET);
  if (tx instanceof FeeBumpTransaction) throw new Error('challenge must not be a fee-bump');
  return tx;
}

/** Sign a challenge as a wallet would (Freighter signs the raw envelope). */
function signAs(challengeXdr: string, keypair: Keypair): string {
  const tx = parse(challengeXdr);
  tx.sign(keypair);
  return tx.toEnvelope().toXDR('base64');
}

/**
 * Rewrite the nonce bytes while leaving the server's signature in place — the
 * exact shape of an attacker editing a challenge they were legitimately issued.
 */
function tamperNonce(challengeXdr: string): string {
  const envelope = xdr.TransactionEnvelope.fromXDR(challengeXdr, 'base64');
  const operation = envelope.v1().tx().operations()[0];
  if (!operation) throw new Error('challenge has no operations');
  operation.body().manageDataOp().dataValue(Buffer.alloc(48, 0x7f));
  return envelope.toXDR('base64');
}

describe('buildChallenge', () => {
  test('issues a server-signed challenge with sequence 0 and a fresh nonce', () => {
    const client = Keypair.random();

    const { xdr: challengeXdr, nonce } = makeService().buildChallenge(client.publicKey());
    const tx = parse(challengeXdr);

    // Sequence 0 is what makes the challenge unsubmittable to the network.
    expect(tx.sequence).toBe('0');
    expect(tx.source).toBe(SERVER.publicKey());
    expect(tx.signatures).toHaveLength(1);
    expect(Buffer.from(nonce, 'base64')).toHaveLength(48);
  });

  test('issues a distinct nonce per challenge', () => {
    const service = makeService();
    const client = Keypair.random();

    const first = service.buildChallenge(client.publicKey());
    const second = service.buildChallenge(client.publicKey());

    expect(first.nonce).not.toBe(second.nonce);
  });

  test('rejects a malformed client address before building', () => {
    expect(() => makeService().buildChallenge('not-an-address')).toThrow(/address/i);
  });
});

describe('verifyChallenge', () => {
  test('accepts a correctly signed challenge and proves the client address', async () => {
    const service = makeService();
    const client = Keypair.random();
    const { xdr: challengeXdr } = service.buildChallenge(client.publicKey());

    const reviewer = await service.verifyChallenge(signAs(challengeXdr, client));

    expect(reviewer.address).toBe(client.publicKey());
    expect(reviewer.expiresAt.getTime()).toBeGreaterThan(reviewer.issuedAt.getTime());
  });

  test('rejects a challenge signed by the wrong key', async () => {
    const service = makeService();
    const client = Keypair.random();
    const impostor = Keypair.random();
    const { xdr: challengeXdr } = service.buildChallenge(client.publicKey());

    await expect(service.verifyChallenge(signAs(challengeXdr, impostor))).rejects.toThrow(
      Sep10VerificationError,
    );
  });

  test('rejects an unsigned challenge', async () => {
    const service = makeService();
    const client = Keypair.random();
    const { xdr: challengeXdr } = service.buildChallenge(client.publicKey());

    await expect(service.verifyChallenge(challengeXdr)).rejects.toThrow(Sep10VerificationError);
  });

  test('rejects a tampered challenge', async () => {
    const service = makeService();
    const client = Keypair.random();
    const { xdr: challengeXdr } = service.buildChallenge(client.publicKey());

    const tampered = signAs(tamperNonce(challengeXdr), client);

    await expect(service.verifyChallenge(tampered)).rejects.toThrow(Sep10VerificationError);
  });

  test('rejects a challenge minted by a different server key', async () => {
    const service = makeService();
    const client = Keypair.random();
    const rogueServer = Keypair.random();
    const rogue = makeService({ serverKeypair: rogueServer });
    const { xdr: challengeXdr } = rogue.buildChallenge(client.publicKey());

    await expect(service.verifyChallenge(signAs(challengeXdr, client))).rejects.toThrow(
      Sep10VerificationError,
    );
  });

  test('rejects unparseable input', async () => {
    await expect(makeService().verifyChallenge('not-xdr')).rejects.toThrow(
      Sep10VerificationError,
    );
  });
});

describe('verifyChallenge expiry', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  test('rejects a challenge presented after its validity window', async () => {
    const service = makeService({ challengeTimeoutSeconds: 300 });
    const client = Keypair.random();
    const { xdr: challengeXdr } = service.buildChallenge(client.publicKey());
    const signed = signAs(challengeXdr, client);

    // Past the 300s window plus SEP-10's 300s clock-skew grace period.
    vi.advanceTimersByTime(601_000);

    await expect(service.verifyChallenge(signed)).rejects.toThrow(Sep10VerificationError);
  });

  test('accepts a challenge presented inside its validity window', async () => {
    const service = makeService({ challengeTimeoutSeconds: 300 });
    const client = Keypair.random();
    const { xdr: challengeXdr } = service.buildChallenge(client.publicKey());
    const signed = signAs(challengeXdr, client);

    vi.advanceTimersByTime(60_000);

    await expect(service.verifyChallenge(signed)).resolves.toMatchObject({
      address: client.publicKey(),
    });
  });
});

describe('replay protection', () => {
  test('rejects a nonce that has already been redeemed', async () => {
    const service = makeService();
    const client = Keypair.random();
    const { xdr: challengeXdr } = service.buildChallenge(client.publicKey());
    const signed = signAs(challengeXdr, client);

    await service.verifyChallenge(signed);

    await expect(service.verifyChallenge(signed)).rejects.toThrow(/replay|already/i);
  });

  test('does not consume the nonce when verification fails', async () => {
    const service = makeService();
    const client = Keypair.random();
    const impostor = Keypair.random();
    const { xdr: challengeXdr } = service.buildChallenge(client.publicKey());

    await expect(service.verifyChallenge(signAs(challengeXdr, impostor))).rejects.toThrow();

    // The legitimate holder must still be able to redeem their own challenge.
    await expect(service.verifyChallenge(signAs(challengeXdr, client))).resolves.toMatchObject({
      address: client.publicKey(),
    });
  });

  test('a challenge issued to one client cannot be redeemed by another', async () => {
    const service = makeService();
    const clientA = Keypair.random();
    const clientB = Keypair.random();
    const { xdr: challengeXdr } = service.buildChallenge(clientA.publicKey());

    // B signs a challenge minted for A. verifyChallengeTxSigners pins the
    // expected signer to the address embedded in the challenge.
    await expect(service.verifyChallenge(signAs(challengeXdr, clientB))).rejects.toThrow(
      Sep10VerificationError,
    );
  });
});

describe('InMemoryNonceStore', () => {
  test('consumes a nonce exactly once', async () => {
    const store = new InMemoryNonceStore();
    const expiresAt = new Date(Date.now() + 60_000);

    await expect(store.consume('abc', expiresAt)).resolves.toBe(true);
    await expect(store.consume('abc', expiresAt)).resolves.toBe(false);
  });

  test('prunes entries past their expiry so memory stays bounded', async () => {
    const now = vi.fn<() => number>().mockReturnValue(1_000);
    const store = new InMemoryNonceStore(now);
    await store.consume('abc', new Date(2_000));

    expect(store.size).toBe(1);
    now.mockReturnValue(3_000);
    await store.consume('other', new Date(4_000));

    expect(store.size).toBe(1);
  });
});
