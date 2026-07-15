import { describe, expect, test, vi } from 'vitest';
import request from 'supertest';
import express, { type Request, type Response } from 'express';
import { Keypair } from '@stellar/stellar-sdk';
import { HmacSessionTokens } from './token.js';
import { requireReviewer, provenReviewer, type ReviewerAuthDeps } from './middleware.js';

const ADDRESS = Keypair.random().publicKey();

function makeTokens(): HmacSessionTokens {
  return new HmacSessionTokens('test-signing-secret-not-a-real-one');
}

/** A probe route that echoes exactly what a real handler would be able to see. */
function buildApp(deps: Partial<ReviewerAuthDeps> = {}, tokens = makeTokens()) {
  const app = express();
  app.use(express.json());
  app.post(
    '/flags/1/approve',
    requireReviewer({
      tokens,
      isAuthorizedReviewer: vi.fn().mockResolvedValue(true),
      ...deps,
    }),
    (req: Request, res: Response) => {
      res.json({
        proven: provenReviewer(req).address,
        body: req.body as unknown,
      });
    },
  );
  return app;
}

function issue(tokens: HmacSessionTokens, address = ADDRESS, ttlMs = 60_000): string {
  const now = Date.now();
  return tokens.issue({
    address,
    issuedAt: new Date(now),
    expiresAt: new Date(now + ttlMs),
  });
}

describe('requireReviewer — 401 unauthenticated', () => {
  test('rejects a request with no Authorization header', async () => {
    const res = await request(buildApp()).post('/flags/1/approve').send({});

    expect(res.status).toBe(401);
    expect(res.body).toEqual({ success: false, data: null, error: expect.any(String) });
  });

  test('rejects a non-Bearer Authorization scheme', async () => {
    const tokens = makeTokens();

    const res = await request(buildApp({}, tokens))
      .post('/flags/1/approve')
      .set('Authorization', `Basic ${issue(tokens)}`)
      .send({});

    expect(res.status).toBe(401);
  });

  test('rejects a structurally invalid token', async () => {
    const res = await request(buildApp())
      .post('/flags/1/approve')
      .set('Authorization', 'Bearer garbage')
      .send({});

    expect(res.status).toBe(401);
  });

  test('rejects a token signed with a different secret', async () => {
    const forged = new HmacSessionTokens('some-other-secret');

    const res = await request(buildApp())
      .post('/flags/1/approve')
      .set('Authorization', `Bearer ${issue(forged)}`)
      .send({});

    expect(res.status).toBe(401);
  });

  test('rejects a token whose payload was edited to swap the address', async () => {
    const tokens = makeTokens();
    const token = issue(tokens);
    const [payload, signature] = token.split('.');
    const decoded = JSON.parse(Buffer.from(String(payload), 'base64url').toString()) as {
      address: string;
    };
    decoded.address = Keypair.random().publicKey();
    const edited = `${Buffer.from(JSON.stringify(decoded)).toString('base64url')}.${signature}`;

    const res = await request(buildApp({}, tokens))
      .post('/flags/1/approve')
      .set('Authorization', `Bearer ${edited}`)
      .send({});

    expect(res.status).toBe(401);
  });

  test('rejects an expired token', async () => {
    const tokens = makeTokens();

    const res = await request(buildApp({}, tokens))
      .post('/flags/1/approve')
      .set('Authorization', `Bearer ${issue(tokens, ADDRESS, -1_000)}`)
      .send({});

    expect(res.status).toBe(401);
  });

  test('does not consult the allowlist when the token is missing', async () => {
    const isAuthorizedReviewer = vi.fn().mockResolvedValue(true);

    await request(buildApp({ isAuthorizedReviewer })).post('/flags/1/approve').send({});

    expect(isAuthorizedReviewer).not.toHaveBeenCalled();
  });
});

describe('requireReviewer — 403 authenticated but not authorized', () => {
  test('rejects a proven address that is not on the reviewer allowlist', async () => {
    const tokens = makeTokens();
    const isAuthorizedReviewer = vi.fn().mockResolvedValue(false);

    const res = await request(buildApp({ isAuthorizedReviewer }, tokens))
      .post('/flags/1/approve')
      .set('Authorization', `Bearer ${issue(tokens)}`)
      .send({});

    // 403, not 401: the identity is proven, it simply has no review authority.
    // Conflating the two hides revoked-reviewer events behind "log in again".
    expect(res.status).toBe(403);
    expect(isAuthorizedReviewer).toHaveBeenCalledWith(ADDRESS);
  });

  test('checks the allowlist against the proven address, never a supplied one', async () => {
    const tokens = makeTokens();
    const isAuthorizedReviewer = vi.fn().mockResolvedValue(false);

    await request(buildApp({ isAuthorizedReviewer }, tokens))
      .post('/flags/1/approve')
      .set('Authorization', `Bearer ${issue(tokens)}`)
      .send({ reviewer: 'attacker-chosen' });

    expect(isAuthorizedReviewer).toHaveBeenCalledWith(ADDRESS);
    expect(isAuthorizedReviewer).not.toHaveBeenCalledWith('attacker-chosen');
  });
});

describe('requireReviewer — success', () => {
  test('admits a proven, allowlisted address and exposes it to the handler', async () => {
    const tokens = makeTokens();

    const res = await request(buildApp({}, tokens))
      .post('/flags/1/approve')
      .set('Authorization', `Bearer ${issue(tokens)}`)
      .send({ note: 'confirmed structuring' });

    expect(res.status).toBe(200);
    expect(res.body.proven).toBe(ADDRESS);
  });

  test('strips a caller-supplied reviewer field from the body', async () => {
    const tokens = makeTokens();

    const res = await request(buildApp({}, tokens))
      .post('/flags/1/approve')
      .set('Authorization', `Bearer ${issue(tokens)}`)
      .send({ reviewer: 'literally anyone', note: 'hi' });

    // The whole point: a handler downstream must not be able to read an
    // attacker-chosen reviewer name even if it tries.
    expect(res.body.body).toEqual({ note: 'hi' });
    expect(res.body.proven).toBe(ADDRESS);
  });

  test('surfaces an allowlist lookup failure as an error, never as an admit', async () => {
    const tokens = makeTokens();
    const isAuthorizedReviewer = vi.fn().mockRejectedValue(new Error('db down'));
    const app = buildApp({ isAuthorizedReviewer }, tokens);
    app.use((_err: Error, _req: Request, res: Response, _next: express.NextFunction) => {
      res.status(500).json({ success: false, data: null, error: 'internal error' });
    });

    const res = await request(app)
      .post('/flags/1/approve')
      .set('Authorization', `Bearer ${issue(tokens)}`)
      .send({});

    expect(res.status).toBe(500);
  });
});

describe('provenReviewer', () => {
  test('throws when called on a request that did not pass the middleware', () => {
    const bare = {} as Request;

    expect(() => provenReviewer(bare)).toThrow(/requireReviewer/);
  });
});
