import { Keypair, StrKey, WebAuth, type Transaction } from '@stellar/stellar-sdk';
import type { AuthenticatedReviewer } from '../types.js';

/**
 * SEP-10 (Stellar Web Authentication) for reviewer identity.
 *
 * Before this existed, `reviewer` was a free-text string the caller supplied,
 * so `curl -d '{"reviewer":"anyone"}' .../approve` could trigger an on-chain
 * freeze and the audit log would faithfully record the attacker's chosen name.
 * SEP-10 replaces that assertion with a proof: the caller must sign a
 * server-minted challenge with the secret key for the address they claim.
 *
 * We deliberately use the SDK's `WebAuth` helpers rather than a bespoke
 * scheme — SEP-10 is what wallets like Freighter already know how to sign,
 * and the SDK's `readChallengeTx` enforces the spec's structural rules
 * (sequence 0, server signature, non-infinite timebounds, 48-byte nonce,
 * `<home domain> auth` Manage Data key) that are easy to get wrong by hand.
 */

/** Nonce persistence for replay protection. Injectable so a DB can replace it. */
export interface NonceStore {
  /**
   * Atomically record a nonce as spent. Returns false if it was already spent,
   * which is exactly the replay case the caller must reject.
   */
  consume(nonce: string, expiresAt: Date): Promise<boolean>;
}

export interface Sep10Config {
  /** Server signing keypair. Passed in — this module never reads process.env. */
  serverKeypair: Keypair;
  networkPassphrase: string;
  homeDomain: string;
  webAuthDomain: string;
  nonceStore: NonceStore;
  /** How long a challenge stays redeemable. SEP-10 recommends ~5 minutes. */
  challengeTimeoutSeconds?: number;
  /** How long the resulting proven session stays valid. */
  sessionTtlSeconds?: number;
}

/** Every rejection path throws this — verification never returns a soft failure. */
export class Sep10VerificationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'Sep10VerificationError';
  }
}

const DEFAULT_CHALLENGE_TIMEOUT_SECONDS = 300;
const DEFAULT_SESSION_TTL_SECONDS = 3600;

/**
 * In-memory replay protection.
 *
 * NOTE: this does not survive a restart and does not coordinate across
 * processes. A restart or a second replica re-opens the replay window for the
 * lifetime of an unexpired challenge (~5 minutes). Replace with a DB- or
 * Redis-backed `NonceStore` before running more than one instance.
 */
export class InMemoryNonceStore implements NonceStore {
  private readonly spent = new Map<string, number>();

  constructor(private readonly now: () => number = Date.now) {}

  /** Exposed for tests to assert pruning actually bounds memory. */
  get size(): number {
    return this.spent.size;
  }

  async consume(nonce: string, expiresAt: Date): Promise<boolean> {
    this.prune();
    if (this.spent.has(nonce)) return false;
    this.spent.set(nonce, expiresAt.getTime());
    return true;
  }

  /** An expired nonce can never be redeemed anyway, so forgetting it is safe. */
  private prune(): void {
    const cutoff = this.now();
    for (const [nonce, expiresAt] of this.spent) {
      if (expiresAt <= cutoff) this.spent.delete(nonce);
    }
  }
}

export class Sep10Service {
  private readonly challengeTimeoutSeconds: number;
  private readonly sessionTtlSeconds: number;

  constructor(private readonly config: Sep10Config) {
    this.challengeTimeoutSeconds =
      config.challengeTimeoutSeconds ?? DEFAULT_CHALLENGE_TIMEOUT_SECONDS;
    this.sessionTtlSeconds = config.sessionTtlSeconds ?? DEFAULT_SESSION_TTL_SECONDS;
  }

  /**
   * Mint a challenge for `clientAddress`. The transaction has sequence number 0
   * so it can never be submitted to the network — signing it proves key custody
   * and nothing else, which is the entire point.
   */
  buildChallenge(clientAddress: string): { xdr: string; nonce: string } {
    if (!StrKey.isValidEd25519PublicKey(clientAddress)) {
      throw new Sep10VerificationError('clientAddress must be a Stellar account address');
    }
    const xdr = WebAuth.buildChallengeTx(
      this.config.serverKeypair,
      clientAddress,
      this.config.homeDomain,
      this.challengeTimeoutSeconds,
      this.config.networkPassphrase,
      this.config.webAuthDomain,
    );
    return { xdr, nonce: this.readNonce(xdr) };
  }

  /**
   * Verify a client-signed challenge and return the *proven* address.
   *
   * Checks, in order: the envelope parses; the server's own signature is intact
   * and the challenge is structurally a SEP-10 challenge for our home domain;
   * it has not expired; the only non-server signature is the client's own; and
   * the nonce has not been redeemed before.
   */
  async verifyChallenge(signedXdr: string): Promise<AuthenticatedReviewer> {
    const { clientAddress, nonce } = this.readAndVerifySignatures(signedXdr);

    const issuedAt = new Date();
    const expiresAt = new Date(issuedAt.getTime() + this.sessionTtlSeconds * 1000);

    // Consumed only after every signature check has passed, so a failed forgery
    // attempt cannot burn the legitimate holder's challenge (a denial of service).
    const fresh = await this.config.nonceStore.consume(
      nonce,
      new Date(issuedAt.getTime() + this.challengeTimeoutSeconds * 1000),
    );
    if (!fresh) throw new Sep10VerificationError('challenge already redeemed (replay)');

    return { address: clientAddress, issuedAt, expiresAt };
  }

  /**
   * Pin the expected signer to the address embedded in the challenge itself, so
   * a challenge minted for A cannot be redeemed by B.
   *
   * This authenticates the client's master key only. Accounts whose signing
   * authority has been moved to other signers (or raised above threshold) are
   * NOT supported — see verifyChallengeTxThreshold if that becomes a requirement.
   */
  private readAndVerifySignatures(signedXdr: string): { clientAddress: string; nonce: string } {
    try {
      const { clientAccountID, tx } = WebAuth.readChallengeTx(
        signedXdr,
        this.config.serverKeypair.publicKey(),
        this.config.networkPassphrase,
        this.config.homeDomain,
        this.config.webAuthDomain,
      );
      WebAuth.verifyChallengeTxSigners(
        signedXdr,
        this.config.serverKeypair.publicKey(),
        this.config.networkPassphrase,
        [clientAccountID],
        this.config.homeDomain,
        this.config.webAuthDomain,
      );
      return { clientAddress: clientAccountID, nonce: nonceOf(tx) };
    } catch (error: unknown) {
      // Never echo the XDR or signature bytes back to the caller.
      const detail = error instanceof Error ? error.message : 'unknown error';
      throw new Sep10VerificationError(`challenge verification failed: ${detail}`);
    }
  }

  /** The nonce is the value of the challenge's first Manage Data operation. */
  private readNonce(challengeXdr: string): string {
    const { tx } = WebAuth.readChallengeTx(
      challengeXdr,
      this.config.serverKeypair.publicKey(),
      this.config.networkPassphrase,
      this.config.homeDomain,
      this.config.webAuthDomain,
    );
    return nonceOf(tx);
  }
}

/**
 * Extract the challenge nonce.
 *
 * Per SEP-10 the Manage Data value is *already* the base64 encoding of 48
 * random bytes — i.e. 64 ASCII characters — so it is read as utf8 and returned
 * verbatim. Re-encoding it as base64 here would double-encode the nonce.
 *
 * `readChallengeTx` has already enforced that this operation exists, is a
 * Manage Data op, and decodes to 48 bytes; the guard keeps that assumption
 * explicit rather than trusting it silently.
 */
function nonceOf(tx: Transaction): string {
  const operation = tx.operations[0];
  if (!operation || operation.type !== 'manageData' || !operation.value) {
    throw new Sep10VerificationError('challenge is missing its nonce operation');
  }
  return operation.value.toString('utf8');
}
