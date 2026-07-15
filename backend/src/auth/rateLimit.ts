import type { Request, Response, NextFunction, RequestHandler } from 'express';

/**
 * Rate limiting for the enforcement endpoints.
 *
 * Authentication answers "who are you"; it does not stop a reviewer whose
 * session token has leaked from hammering approve/dismiss. Dependency-free and
 * clock-injectable so the window behaviour can be tested deterministically
 * rather than with sleeps.
 *
 * NOTE: in-memory, like the nonce store — counters reset on restart and are
 * per-process, so N replicas allow N times the limit. Adequate for a single
 * instance; move to a shared store before scaling out.
 */

export interface RateLimitOptions {
  /** Maximum requests allowed per key within the window. */
  limit: number;
  windowMs: number;
  /** Injectable clock; defaults to the wall clock. */
  now?: () => number;
  /** Derives the bucket key. Defaults to the caller's IP. */
  keyOf?: (req: Request) => string;
}

const MS_PER_SECOND = 1000;

/**
 * A sliding-window counter. Each key holds the timestamps of its recent hits;
 * hits age out individually, so a caller cannot burst at a fixed window's edge
 * the way a naive reset-every-N-ms counter allows.
 */
export class SlidingWindowLimiter {
  private readonly hits = new Map<string, number[]>();
  private readonly limit: number;
  private readonly windowMs: number;
  private readonly now: () => number;

  constructor(options: Pick<RateLimitOptions, 'limit' | 'windowMs' | 'now'>) {
    if (options.limit < 1) throw new Error('rate limit must be at least 1');
    if (options.windowMs < 1) throw new Error('rate limit window must be positive');
    this.limit = options.limit;
    this.windowMs = options.windowMs;
    this.now = options.now ?? Date.now;
  }

  /** Exposed for tests to assert idle keys are dropped. */
  get size(): number {
    return this.hits.size;
  }

  /** Record a hit if the key is under its limit. Returns false when blocked. */
  tryConsume(key: string): boolean {
    this.prune();
    const recent = this.recentHits(key);
    if (recent.length >= this.limit) return false;
    recent.push(this.now());
    this.hits.set(key, recent);
    return true;
  }

  /** Milliseconds until the key's oldest hit ages out. 0 when not limited. */
  retryAfterMs(key: string): number {
    const recent = this.recentHits(key);
    const oldest = recent[0];
    if (recent.length < this.limit || oldest === undefined) return 0;
    return Math.max(0, oldest + this.windowMs - this.now());
  }

  private recentHits(key: string): number[] {
    const cutoff = this.now() - this.windowMs;
    return (this.hits.get(key) ?? []).filter((at) => at > cutoff);
  }

  /** Drop keys with no live hits, so idle callers do not accumulate forever. */
  private prune(): void {
    const cutoff = this.now() - this.windowMs;
    for (const [key, timestamps] of this.hits) {
      const live = timestamps.filter((at) => at > cutoff);
      if (live.length === 0) this.hits.delete(key);
      else this.hits.set(key, live);
    }
  }
}

/** Express middleware form. Returns 429 with a Retry-After header when blocked. */
export function rateLimit(options: RateLimitOptions): RequestHandler {
  const limiter = new SlidingWindowLimiter(options);
  const keyOf = options.keyOf ?? ((req: Request) => req.ip ?? 'unknown');

  return (req: Request, res: Response, next: NextFunction): void => {
    const key = keyOf(req);
    if (limiter.tryConsume(key)) {
      next();
      return;
    }
    const retryAfterMs = limiter.retryAfterMs(key);
    res.setHeader('Retry-After', String(Math.ceil(retryAfterMs / MS_PER_SECOND)));
    res.status(429).json({ success: false, data: null, error: 'too many requests' });
  };
}
