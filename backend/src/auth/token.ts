import { createHmac, timingSafeEqual } from 'node:crypto';
import { StrKey } from '@stellar/stellar-sdk';
import type { AuthenticatedReviewer } from '../types.js';

/**
 * Session tokens for reviewers who have completed SEP-10.
 *
 * SEP-10 servers conventionally hand back a JWT. We issue an equivalent
 * HMAC-SHA256 bearer token using only node:crypto rather than adding a JWT
 * dependency: the payload is fixed and internal, so the parts of JWT that earn
 * their keep (alg negotiation, JWKS, third-party verifiers) buy us nothing,
 * and `alg: none` / algorithm-confusion bugs are the classic way JWT auth is
 * defeated. Format is `base64url(payload).base64url(hmac)`.
 *
 * These are bearer tokens: anyone holding one is the reviewer until it expires.
 * They must only ever travel over TLS, and must never be logged.
 */
export interface SessionTokens {
  issue(reviewer: AuthenticatedReviewer): string;
  /** Returns the proven reviewer, or throws. Never returns null on failure. */
  verify(token: string): AuthenticatedReviewer;
}

export class SessionTokenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SessionTokenError';
  }
}

interface TokenPayload {
  address: string;
  issuedAt: number;
  expiresAt: number;
}

export class HmacSessionTokens implements SessionTokens {
  private readonly key: Buffer;

  constructor(signingSecret: string) {
    if (signingSecret.length < 16) {
      throw new Error('session signing secret must be at least 16 characters');
    }
    this.key = Buffer.from(signingSecret, 'utf8');
  }

  issue(reviewer: AuthenticatedReviewer): string {
    const payload: TokenPayload = {
      address: reviewer.address,
      issuedAt: reviewer.issuedAt.getTime(),
      expiresAt: reviewer.expiresAt.getTime(),
    };
    const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
    return `${encoded}.${this.sign(encoded)}`;
  }

  verify(token: string): AuthenticatedReviewer {
    const [encoded, signature] = token.split('.');
    if (!encoded || !signature) throw new SessionTokenError('malformed session token');
    if (!this.signatureMatches(encoded, signature)) {
      throw new SessionTokenError('session token signature is invalid');
    }

    const payload = decodePayload(encoded);
    if (payload.expiresAt <= Date.now()) throw new SessionTokenError('session token has expired');

    return {
      address: payload.address,
      issuedAt: new Date(payload.issuedAt),
      expiresAt: new Date(payload.expiresAt),
    };
  }

  private sign(encoded: string): string {
    return createHmac('sha256', this.key).update(encoded).digest('base64url');
  }

  /** Constant-time compare: a fast-exit compare leaks the signature byte by byte. */
  private signatureMatches(encoded: string, signature: string): boolean {
    const expected = Buffer.from(this.sign(encoded), 'utf8');
    const actual = Buffer.from(signature, 'utf8');
    if (expected.length !== actual.length) return false;
    return timingSafeEqual(expected, actual);
  }
}

/** Parse the payload only after the HMAC has been checked. */
function decodePayload(encoded: string): TokenPayload {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
  } catch {
    throw new SessionTokenError('session token payload is not readable');
  }
  if (!isTokenPayload(parsed)) throw new SessionTokenError('session token payload is malformed');
  return parsed;
}

function isTokenPayload(value: unknown): value is TokenPayload {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.address === 'string' &&
    StrKey.isValidEd25519PublicKey(candidate.address) &&
    typeof candidate.issuedAt === 'number' &&
    typeof candidate.expiresAt === 'number'
  );
}
