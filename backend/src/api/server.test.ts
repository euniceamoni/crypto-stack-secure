import { describe, expect, test, vi } from 'vitest';
import request from 'supertest';
import { buildServer, type ApiDeps } from './server.js';

function makeDeps(overrides: Partial<ApiDeps> = {}): ApiDeps {
  return {
    accounts: { list: vi.fn().mockResolvedValue([]), get: vi.fn(), add: vi.fn(), remove: vi.fn() },
    transactions: { recentForAccount: vi.fn().mockResolvedValue([]) },
    flags: { listByStatus: vi.fn().mockResolvedValue([]) },
    audit: { list: vi.fn().mockResolvedValue([]), record: vi.fn() },
    denylist: { add: vi.fn(), remove: vi.fn() },
    policyState: { get: vi.fn().mockResolvedValue(null) },
    review: { approve: vi.fn(), dismiss: vi.fn() },
    contract: { getStatus: vi.fn().mockResolvedValue(null) },
    ...overrides,
  } as unknown as ApiDeps;
}

describe('CORS', () => {
  test('allows the configured dashboard origin', async () => {
    const app = buildServer(makeDeps(), { corsOrigin: 'http://localhost:3100' });

    const res = await request(app).get('/accounts').set('Origin', 'http://localhost:3100');

    expect(res.headers['access-control-allow-origin']).toBe('http://localhost:3100');
  });

  test('answers preflight OPTIONS with allowed methods', async () => {
    const app = buildServer(makeDeps(), { corsOrigin: 'http://localhost:3100' });

    const res = await request(app)
      .options('/flags/1/approve')
      .set('Origin', 'http://localhost:3100')
      .set('Access-Control-Request-Method', 'POST');

    expect(res.status).toBe(204);
    expect(res.headers['access-control-allow-methods']).toContain('POST');
  });

  test('does not reflect a disallowed origin', async () => {
    const app = buildServer(makeDeps(), { corsOrigin: 'http://localhost:3100' });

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
