import { describe, expect, test } from 'vitest';
import request from 'supertest';
import express from 'express';
import { SlidingWindowLimiter, rateLimit } from './rateLimit.js';

/** A hand-cranked clock: real timers make limiter tests slow and flaky. */
function fakeClock(start = 0) {
  let now = start;
  return {
    now: () => now,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe('SlidingWindowLimiter', () => {
  test('admits requests up to the limit', () => {
    const clock = fakeClock();
    const limiter = new SlidingWindowLimiter({ limit: 3, windowMs: 1_000, now: clock.now });

    expect(limiter.tryConsume('a')).toBe(true);
    expect(limiter.tryConsume('a')).toBe(true);
    expect(limiter.tryConsume('a')).toBe(true);
  });

  test('blocks past the threshold', () => {
    const clock = fakeClock();
    const limiter = new SlidingWindowLimiter({ limit: 2, windowMs: 1_000, now: clock.now });

    limiter.tryConsume('a');
    limiter.tryConsume('a');

    expect(limiter.tryConsume('a')).toBe(false);
  });

  test('recovers once the window has passed', () => {
    const clock = fakeClock();
    const limiter = new SlidingWindowLimiter({ limit: 2, windowMs: 1_000, now: clock.now });
    limiter.tryConsume('a');
    limiter.tryConsume('a');
    expect(limiter.tryConsume('a')).toBe(false);

    clock.advance(1_001);

    expect(limiter.tryConsume('a')).toBe(true);
  });

  test('expires hits individually rather than clearing the whole window', () => {
    const clock = fakeClock();
    const limiter = new SlidingWindowLimiter({ limit: 2, windowMs: 1_000, now: clock.now });
    limiter.tryConsume('a');
    clock.advance(600);
    limiter.tryConsume('a');

    clock.advance(500); // first hit aged out, second has not
    expect(limiter.tryConsume('a')).toBe(true);
    expect(limiter.tryConsume('a')).toBe(false);
  });

  test('tracks keys independently', () => {
    const clock = fakeClock();
    const limiter = new SlidingWindowLimiter({ limit: 1, windowMs: 1_000, now: clock.now });

    expect(limiter.tryConsume('a')).toBe(true);
    expect(limiter.tryConsume('b')).toBe(true);
    expect(limiter.tryConsume('a')).toBe(false);
  });

  test('retryAfterMs reports when the caller may try again', () => {
    const clock = fakeClock();
    const limiter = new SlidingWindowLimiter({ limit: 1, windowMs: 1_000, now: clock.now });
    limiter.tryConsume('a');

    clock.advance(400);

    expect(limiter.retryAfterMs('a')).toBe(600);
  });

  test('drops idle keys so memory stays bounded', () => {
    const clock = fakeClock();
    const limiter = new SlidingWindowLimiter({ limit: 1, windowMs: 1_000, now: clock.now });
    limiter.tryConsume('a');
    expect(limiter.size).toBe(1);

    clock.advance(1_001);
    limiter.tryConsume('b');

    expect(limiter.size).toBe(1);
  });
});

describe('rateLimit middleware', () => {
  function buildApp(clock: { now: () => number }) {
    const app = express();
    app.post(
      '/flags/1/approve',
      rateLimit({ limit: 2, windowMs: 1_000, now: clock.now }),
      (_req, res) => {
        res.json({ success: true, data: { ok: true }, error: null });
      },
    );
    return app;
  }

  test('returns 429 past the threshold and recovers after the window', async () => {
    const clock = fakeClock();
    const app = buildApp(clock);

    await request(app).post('/flags/1/approve').expect(200);
    await request(app).post('/flags/1/approve').expect(200);
    const blocked = await request(app).post('/flags/1/approve');

    expect(blocked.status).toBe(429);
    expect(blocked.body).toEqual({ success: false, data: null, error: expect.any(String) });
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThanOrEqual(1);

    clock.advance(1_001);

    await request(app).post('/flags/1/approve').expect(200);
  });

  test('keys by a caller-supplied key function when given one', async () => {
    const clock = fakeClock();
    const app = express();
    app.post(
      '/probe',
      rateLimit({
        limit: 1,
        windowMs: 1_000,
        now: clock.now,
        keyOf: (req) => String(req.headers['x-actor'] ?? 'anon'),
      }),
      (_req, res) => {
        res.json({ ok: true });
      },
    );

    await request(app).post('/probe').set('x-actor', 'alice').expect(200);
    await request(app).post('/probe').set('x-actor', 'bob').expect(200);
    await request(app).post('/probe').set('x-actor', 'alice').expect(429);
  });
});
