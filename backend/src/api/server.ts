import express, { type Request, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import type { AccountsRepo } from '../db/repositories/accounts.js';
import type { TransactionsRepo } from '../db/repositories/transactions.js';
import type { FlagsRepo } from '../db/repositories/flags.js';
import type { AuditRepo } from '../db/repositories/audit.js';
import type { DenylistRepo } from '../db/repositories/denylist.js';
import type { PolicyStateRepo } from '../db/repositories/policyState.js';
import type { ReviewService } from '../enforcement/reviewService.js';
import type { GuardianContractClient } from '../enforcement/guardianContract.js';

export interface ApiDeps {
  accounts: AccountsRepo;
  transactions: TransactionsRepo;
  flags: FlagsRepo;
  audit: AuditRepo;
  denylist: DenylistRepo;
  policyState: PolicyStateRepo;
  review: ReviewService;
  contract: GuardianContractClient;
}

export interface ApiOptions {
  /** Exact dashboard origin allowed to call the API from a browser. */
  corsOrigin?: string | undefined;
}

const STELLAR_ADDRESS = /^G[A-Z2-7]{55}$/;

const addAccountSchema = z.object({
  address: z.string().regex(STELLAR_ADDRESS, 'must be a Stellar account address'),
  label: z.string().max(200).nullish(),
});

const reviewSchema = z.object({
  reviewer: z.string().min(1).max(200),
  note: z.string().max(2000).nullish(),
});

const denylistSchema = z.object({
  address: z.string().regex(STELLAR_ADDRESS),
  reason: z.string().min(1).max(500),
});

const flagStatusSchema = z.enum(['pending', 'approved', 'dismissed']);

const automationSchema = z.object({
  level: z.enum(['manual', 'notify']),
});

function ok(res: Response, data: unknown): void {
  res.json({ success: true, data, error: null });
}

function fail(res: Response, status: number, message: string): void {
  res.status(status).json({ success: false, data: null, error: message });
}

/** Wrap async handlers so rejections reach the error middleware. */
function wrap(handler: (req: Request, res: Response) => Promise<void>) {
  return (req: Request, res: Response, next: NextFunction) => {
    handler(req, res).catch(next);
  };
}

export function buildServer(deps: ApiDeps, options: ApiOptions = {}): express.Express {
  const app = express();

  // Exact-origin CORS: reflect only the configured dashboard origin, so a
  // browser can reach the API without opening it to arbitrary sites.
  if (options.corsOrigin) {
    const allowed = options.corsOrigin;
    app.use((req: Request, res: Response, next: NextFunction) => {
      if (req.headers.origin === allowed) {
        res.setHeader('Access-Control-Allow-Origin', allowed);
        res.setHeader('Vary', 'Origin');
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      }
      if (req.method === 'OPTIONS') {
        res.status(204).end();
        return;
      }
      next();
    });
  }

  app.use(express.json());

  app.get('/health', (_req, res) => ok(res, { status: 'ok' }));

  // ----- monitored accounts -----
  app.get(
    '/accounts',
    wrap(async (_req, res) => ok(res, await deps.accounts.list())),
  );

  app.post(
    '/accounts',
    wrap(async (req, res) => {
      const parsed = addAccountSchema.safeParse(req.body);
      if (!parsed.success) return fail(res, 400, parsed.error.issues[0]?.message ?? 'invalid');
      await deps.accounts.add(parsed.data.address, parsed.data.label ?? null);
      await deps.audit.record('api', 'account_added', parsed.data.address, {});
      ok(res, await deps.accounts.get(parsed.data.address));
    }),
  );

  app.delete(
    '/accounts/:address',
    wrap(async (req, res) => {
      const address = String(req.params.address);
      await deps.accounts.remove(address);
      await deps.audit.record('api', 'account_removed', address, {});
      ok(res, { removed: address });
    }),
  );

  // Per-account automation level (Phase 6). 'manual' = human approves every
  // freeze; 'notify' = auto-freeze at very high confidence, always alerting.
  app.post(
    '/accounts/:address/automation',
    wrap(async (req, res) => {
      const address = String(req.params.address);
      const parsed = automationSchema.safeParse(req.body);
      if (!parsed.success) return fail(res, 400, 'level must be manual or notify');
      await deps.accounts.setAutomationLevel(address, parsed.data.level);
      await deps.audit.record('api', 'automation_level_set', address, {
        level: parsed.data.level,
      });
      ok(res, await deps.accounts.get(address));
    }),
  );

  // Fast-track override: an account owner requests expedited review of the
  // account's latest flag. Records the request; SLA tracking lives off the
  // audit trail. Never mutates enforcement state directly.
  app.post(
    '/accounts/:address/request-review',
    wrap(async (req, res) => {
      const address = String(req.params.address);
      const parsed = reviewSchema.safeParse(req.body);
      if (!parsed.success) return fail(res, 400, 'reviewer is required');
      await deps.audit.record(parsed.data.reviewer, 'review_requested', address, {
        note: parsed.data.note ?? null,
        requestedAt: new Date().toISOString(),
      });
      ok(res, { requested: address });
    }),
  );

  app.get(
    '/accounts/:address/transactions',
    wrap(async (req, res) => {
      const limit = Math.min(Number(req.query.limit ?? 50), 500);
      ok(res, await deps.transactions.recentForAccount(String(req.params.address), limit));
    }),
  );

  app.get(
    '/accounts/:address/policy',
    wrap(async (req, res) => {
      const address = String(req.params.address);
      const [mirror, onChainStatus] = await Promise.all([
        deps.policyState.get(address),
        deps.contract.getStatus(address),
      ]);
      ok(res, { mirror, onChainStatus });
    }),
  );

  // ----- review queue -----
  app.get(
    '/flags',
    wrap(async (req, res) => {
      const status = flagStatusSchema.safeParse(req.query.status ?? 'pending');
      if (!status.success) return fail(res, 400, 'invalid status');
      ok(res, await deps.flags.listByStatus(status.data));
    }),
  );

  app.post(
    '/flags/:id/approve',
    wrap(async (req, res) => {
      const parsed = reviewSchema.safeParse(req.body);
      if (!parsed.success) return fail(res, 400, 'reviewer is required');
      const result = await deps.review.approve(
        Number(req.params.id),
        parsed.data.reviewer,
        parsed.data.note ?? null,
      );
      if (!result) return fail(res, 409, 'flag not found or already resolved');
      ok(res, result);
    }),
  );

  app.post(
    '/flags/:id/dismiss',
    wrap(async (req, res) => {
      const parsed = reviewSchema.safeParse(req.body);
      if (!parsed.success) return fail(res, 400, 'reviewer is required');
      const flag = await deps.review.dismiss(
        Number(req.params.id),
        parsed.data.reviewer,
        parsed.data.note ?? null,
      );
      if (!flag) return fail(res, 409, 'flag not found or already resolved');
      ok(res, flag);
    }),
  );

  // ----- denylist -----
  app.post(
    '/denylist',
    wrap(async (req, res) => {
      const parsed = denylistSchema.safeParse(req.body);
      if (!parsed.success) return fail(res, 400, parsed.error.issues[0]?.message ?? 'invalid');
      await deps.denylist.add(parsed.data.address, parsed.data.reason);
      await deps.audit.record('api', 'denylist_added', parsed.data.address, {
        reason: parsed.data.reason,
      });
      ok(res, parsed.data);
    }),
  );

  app.delete(
    '/denylist/:address',
    wrap(async (req, res) => {
      const address = String(req.params.address);
      await deps.denylist.remove(address);
      await deps.audit.record('api', 'denylist_removed', address, {});
      ok(res, { removed: address });
    }),
  );

  // ----- audit trail -----
  app.get(
    '/audit',
    wrap(async (req, res) => {
      const limit = Math.min(Number(req.query.limit ?? 100), 1000);
      ok(res, await deps.audit.list(limit));
    }),
  );

  // Central error handler: log details, return a generic message.
  app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
    console.error('api error:', err);
    fail(res, 500, 'internal error');
  });

  return app;
}
