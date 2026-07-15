import { describe, expect, test } from 'vitest';
import { Keypair } from '@stellar/stellar-sdk';
import { HmacSessionTokens, SessionTokenError } from './token.js';
import type { AuthenticatedReviewer } from '../types.js';

const SECRET = 'a-sufficiently-long-test-secret';

function makeReviewer(ttlMs = 60_000): AuthenticatedReviewer {
  const now = Date.now();
  return {
    address: Keypair.random().publicKey(),
    issuedAt: new Date(now),
    expiresAt: new Date(now + ttlMs),
  };
}

describe('HmacSessionTokens', () => {
  test('round-trips a proven reviewer', () => {
    const tokens = new HmacSessionTokens(SECRET);
    const reviewer = makeReviewer();

    const verified = tokens.verify(tokens.issue(reviewer));

    expect(verified.address).toBe(reviewer.address);
    expect(verified.issuedAt).toEqual(reviewer.issuedAt);
    expect(verified.expiresAt).toEqual(reviewer.expiresAt);
  });

  test('rejects a token signed with a different secret', () => {
    const issued = new HmacSessionTokens(SECRET).issue(makeReviewer());

    expect(() => new HmacSessionTokens('a-completely-different-secret').verify(issued)).toThrow(
      SessionTokenError,
    );
  });

  test('rejects a token whose payload was swapped for another address', () => {
    const tokens = new HmacSessionTokens(SECRET);
    const token = tokens.issue(makeReviewer());
    const signature = token.split('.')[1];
    const forgedPayload = Buffer.from(
      JSON.stringify({
        address: Keypair.random().publicKey(),
        issuedAt: Date.now(),
        expiresAt: Date.now() + 60_000,
      }),
    ).toString('base64url');

    expect(() => tokens.verify(`${forgedPayload}.${signature}`)).toThrow(SessionTokenError);
  });

  test('rejects a token whose expiry was extended', () => {
    const tokens = new HmacSessionTokens(SECRET);
    const reviewer = makeReviewer();
    const token = tokens.issue(reviewer);
    const [payload, signature] = token.split('.');
    const decoded = JSON.parse(
      Buffer.from(String(payload), 'base64url').toString(),
    ) as Record<string, unknown>;
    decoded.expiresAt = Date.now() + 10_000_000;
    const extended = `${Buffer.from(JSON.stringify(decoded)).toString('base64url')}.${signature}`;

    expect(() => tokens.verify(extended)).toThrow(SessionTokenError);
  });

  test('rejects an expired token even though its signature is valid', () => {
    const tokens = new HmacSessionTokens(SECRET);

    const token = tokens.issue(makeReviewer(-1));

    expect(() => tokens.verify(token)).toThrow(/expired/);
  });

  test.each([
    ['empty', ''],
    ['no separator', 'abcdef'],
    ['empty signature', 'abcdef.'],
    ['payload is not json', `${Buffer.from('nope').toString('base64url')}.sig`],
  ])('rejects a malformed token (%s)', (_label, token) => {
    expect(() => new HmacSessionTokens(SECRET).verify(token)).toThrow(SessionTokenError);
  });

  test('rejects a signed payload whose address is not a Stellar address', () => {
    const tokens = new HmacSessionTokens(SECRET);
    // Sign a structurally valid but semantically bogus payload the way the
    // server itself would, to prove the payload shape is validated too.
    const payload = Buffer.from(
      JSON.stringify({ address: 'console-operator', issuedAt: 0, expiresAt: Date.now() + 1000 }),
    ).toString('base64url');
    const signed = tokens.issue({
      address: Keypair.random().publicKey(),
      issuedAt: new Date(),
      expiresAt: new Date(Date.now() + 1000),
    });
    const forged = `${payload}.${signed.split('.')[1]}`;

    expect(() => tokens.verify(forged)).toThrow(SessionTokenError);
  });

  test('refuses a signing secret too short to be worth signing with', () => {
    expect(() => new HmacSessionTokens('short')).toThrow(/16 characters/);
  });
});
