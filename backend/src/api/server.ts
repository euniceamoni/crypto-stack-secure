import express, { type Request, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import type { AccountsRepo } from '../db/repositories/accounts.js';
import type { TransactionsRepo } from '../db/repositories/transactions.js';
import type { FlagsRepo } from '../db/repositories/flags.js';
import type { AuditRepo } from '../db/repositories/audit.js';
import type { DenylistRepo } from '../db/repositories/denylist.js';
import type { PolicyStateRepo } from '../db/repositories/policyState.js';
import type { ReviewersRepo } from '../db/repositories/reviewers.js';
import type { AssetsRepo } from '../db/repositories/assets.js';
import type { ReviewService } from '../enforcement/reviewService.js';
import type { GuardianContractClient } from '../enforcement/guardianContract.js';
import type { AssetEnforcer } from '../enforcement/assetEnforcer.js';
import type { Sep10Service } from '../auth/sep10.js';
import type { SessionTokens } from '../auth/token.js';
import { requireReviewer, provenReviewer } from '../auth/middleware.js';
import { rateLimit } from '../auth/rateLimit.js';
import type { FreezeOutcome } from '../types.js';

export interface ApiDeps {
  accounts: AccountsRepo;
  transactions: TransactionsRepo;
  flags: FlagsRepo;
  audit: AuditRepo;
  denylist: DenylistRepo;
  policyState: PolicyStateRepo;
  review: ReviewService;
  contract: GuardianContractClient;
  /** The reviewer allowlist: the 403 gate, distinct from proving identity. */
  reviewers: ReviewersRepo;
  /** Which assets a freeze must bind for the account it targets. */
  assets: AssetsRepo;
  /** Turns a recorded freeze into an actual halt, and reports when it cannot. */
  assetEnforcer: AssetEnforcer;
  sep10: Sep10Service;
  tokens: SessionTokens;
}

export interface RateLimitWindow {
  limit: number;
  windowMs: number;
}

export interface ApiOptions {
  /** Exact dashboard origin allowed to call the API from a browser. */
  corsOrigin?: string | undefined;
  /**
   * Public address of the enforcement (contract admin) key.
   *
   * `set_policy` calls `caller.require_auth()`, and the only signature this
   * service can produce is the enforcement key's — so the admin is the only
   * caller it can ever present. Omitted (no key configured) means policy writes
   * are impossible, and the endpoint says so with a 503 rather than building a
   * transaction that cannot be signed.
   */
  enforcementAddress?: string | undefined;
  authRateLimit?: RateLimitWindow | undefined;
  enforcementRateLimit?: RateLimitWindow | undefined;
}

const STELLAR_ADDRESS = /^G[A-Z2-7]{55}$/;

/** Display decimal with at most stroop precision. See GuardianPolicy's units note. */
const DISPLAY_DECIMAL = /^\d+(?:\.\d{1,7})?$/;

/** Mirrors MAX_APPROVERS / MAX_ALLOWED_COUNTERPARTIES in contracts/guardian/src/types.rs. */
const MAX_APPROVERS = 20;
const MAX_ALLOWED_COUNTERPARTIES = 100;

/** Challenge minting and verification are cheap to attempt and worth flooding. */
const DEFAULT_AUTH_RATE_LIMIT: RateLimitWindow = { limit: 10, windowMs: 60_000 };
/** A leaked session token must not be able to hammer the freeze path. */
const DEFAULT_ENFORCEMENT_RATE_LIMIT: RateLimitWindow = { limit: 30, windowMs: 60_000 };

const addAccountSchema = z.object({
  address: z.string().regex(STELLAR_ADDRESS, 'must be a Stellar account address'),
  label: z.string().max(200).nullish(),
});

/**
 * Review actions carry a note and nothing else.
 *
 * There is deliberately no `reviewer` field: identity comes from
 * `provenReviewer(req)` and may not be asserted by the caller. A field here
 * would be a field a handler could read, and reading it is the bug.
 */
const reviewSchema = z.object({
  note: z.string().max(2000).nullish(),
});

/**
 * Fast-track review request from an account owner. Unauthenticated, so the
 * name it carries is self-asserted and is recorded as request *detail*, never
 * as the audit actor. See the endpoint for why.
 */
const reviewRequestSchema = z.object({
  reviewer: z.string().min(1).max(200),
  note: z.string().max(2000).nullish(),
});

const challengeSchema = z.object({
  address: z.string().regex(STELLAR_ADDRESS, 'address must be a Stellar account address'),
});

const verifySchema = z.object({
  signedXdr: z.string().min(1, 'signedXdr is required'),
});

/**
 * A policy as the operator states it.
 *
 * UNITS: `maxTxAmount` is a DISPLAY DECIMAL string ('500.0000000'), not
 * stroops. guardianContract.toStroops() multiplies by 1e7 on the way to the
 * chain. Sending stroops here sets a ceiling ten million times too high, which
 * silently disables structuring detection — so sub-stroop precision is rejected
 * rather than truncated, and the boundary is crossed exactly once, downstream.
 */
const policySchema = z
  .object({
    maxTxAmount: z
      .string()
      .regex(DISPLAY_DECIMAL, 'maxTxAmount must be a decimal amount with at most 7 places (XLM, not stroops)')
      // String test, not parseFloat: any nonzero digit means positive, with no
      // float rounding anywhere near a money value.
      .refine((value) => /[1-9]/.test(value), 'maxTxAmount must be greater than zero'),
    allowlistMode: z.boolean(),
    allowedCounterparties: z.array(z.string().regex(STELLAR_ADDRESS)).max(MAX_ALLOWED_COUNTERPARTIES),
    approvers: z.array(z.string().regex(STELLAR_ADDRESS)).min(1).max(MAX_APPROVERS),
    unfreezeThreshold: z.number().int().min(1),
  })
  // The contract rejects this as InvalidPolicy; catching it here keeps an
  // un-unfreezable account from ever being proposed.
  .refine((policy) => policy.unfreezeThreshold <= policy.approvers.length, {
    message: 'unfreezeThreshold cannot exceed the number of approvers',
    path: ['unfreezeThreshold'],
  });

const unfreezeSchema = z
  .object({
    approvals: z
      .array(
        z.object({
          approver: z.string().regex(STELLAR_ADDRESS, 'approver must be a Stellar account address'),
          signedXdr: z.string().min(1),
        }),
      )
      // No approval can be synthesized by this service; an empty list is a
      // caller error, not a request to unfreeze unilaterally.
      .min(1, 'at least one approval is required'),
  })
  .refine(
    (body) => new Set(body.approvals.map((a) => a.approver)).size === body.approvals.length,
    { message: 'approvals must come from distinct approvers', path: ['approvals'] },
  );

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

/**
 * Bind a recorded freeze to the assets the account actually holds.
 *
 * The contract freeze has already landed and cannot be undone, so a failure
 * here must not become a 500 that loses the outcome: the honest report is a
 * freeze that binds nothing. `fullyBinding: false` is exactly that statement.
 */
async function enforceAssets(
  deps: ApiDeps,
  account: string,
  contractTxHash: string,
  actor: string,
): Promise<FreezeOutcome> {
  try {
    const assets = await deps.assets.listForAccount(account);
    const outcome = await deps.assetEnforcer.enforceFreeze(account, assets, contractTxHash);
    if (!outcome.fullyBinding) {
      await deps.audit.record(actor, 'freeze_not_fully_binding', account, {
        contractTxHash,
        assetResults: outcome.assetResults,
      });
    }
    return outcome;
  } catch (error: unknown) {
    await deps.audit.record(actor, 'asset_enforcement_failed', account, {
      contractTxHash,
      error: error instanceof Error ? error.message : String(error),
    });
    return { contractTxHash, assetResults: [], fullyBinding: false };
  }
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
        // Authorization must be listed or the browser will not send the
        // reviewer's session token on the enforcement endpoints.
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
      }
      if (req.method === 'OPTIONS') {
        res.status(204).end();
        return;
      }
      next();
    });
  }

  app.use(express.json());

  // Identity is proven (SEP-10 + session token); authority is the allowlist.
  // Kept as two questions so a revoked reviewer's attempt (403) never reads as
  // an anonymous one (401).
  const authenticated = requireReviewer({
    tokens: deps.tokens,
    isAuthorizedReviewer: (address) => deps.reviewers.isAuthorized(address),
  });
  const authLimit = rateLimit(options.authRateLimit ?? DEFAULT_AUTH_RATE_LIMIT);
  const enforcementLimit = rateLimit(
    options.enforcementRateLimit ?? DEFAULT_ENFORCEMENT_RATE_LIMIT,
  );

  app.get('/health', (_req, res) => ok(res, { status: 'ok' }));

  // ----- SEP-10 reviewer authentication -----
  // Rate limited ahead of any work: minting and verification are both cheap to
  // ask for and expensive to serve at volume.
  app.get(
    '/auth/challenge',
    authLimit,
    wrap(async (req, res) => {
      const parsed = challengeSchema.safeParse(req.query);
      if (!parsed.success) return fail(res, 400, parsed.error.issues[0]?.message ?? 'invalid');
      const challenge = deps.sep10.buildChallenge(parsed.data.address);
      ok(res, challenge);
    }),
  );

  app.post(
    '/auth/verify',
    authLimit,
    wrap(async (req, res) => {
      const parsed = verifySchema.safeParse(req.body);
      if (!parsed.success) return fail(res, 400, parsed.error.issues[0]?.message ?? 'invalid');
      try {
        const reviewer = await deps.sep10.verifyChallenge(parsed.data.signedXdr);
        // The token is the credential itself: it is returned once and never
        // logged, echoed, or audited.
        ok(res, { token: deps.tokens.issue(reviewer) });
      } catch {
        // A failed proof is an unauthenticated caller, and the reason is not
        // theirs to learn — it would tell a forger which half landed.
        fail(res, 401, 'challenge verification failed');
      }
    }),
  );

  // ----- monitored accounts -----
  app.get(
    '/accounts',
    wrap(async (_req, res) => ok(res, await deps.accounts.list())),
  );

  app.post(
    '/accounts',
    authenticated,
    wrap(async (req, res) => {
      const parsed = addAccountSchema.safeParse(req.body);
      if (!parsed.success) return fail(res, 400, parsed.error.issues[0]?.message ?? 'invalid');
      await deps.accounts.add(parsed.data.address, parsed.data.label ?? null);
      await deps.audit.record(
        provenReviewer(req).address,
        'account_added',
        parsed.data.address,
        {},
      );
      ok(res, await deps.accounts.get(parsed.data.address));
    }),
  );

  // Gated: removing an account stops monitoring it. Disabling protection is a
  // privileged act, even though it enforces nothing itself.
  app.delete(
    '/accounts/:address',
    authenticated,
    wrap(async (req, res) => {
      const address = String(req.params.address);
      await deps.accounts.remove(address);
      await deps.audit.record(provenReviewer(req).address, 'account_removed', address, {});
      ok(res, { removed: address });
    }),
  );

  // Per-account automation level (Phase 6). 'manual' = human approves every
  // freeze; 'notify' = auto-freeze at very high confidence, always alerting.
  //
  // GATED, and this is load-bearing. While this was open, an unauthenticated
  // caller could arm autonomous enforcement on any account — set 'notify' here,
  // then poison the (also-open) denylist with a counterparty the victim
  // transacts with. The denylist rule scores 100, clearing the >=95 auto-freeze
  // bar, and Guardian's own admin key signs the freeze. No credentials at any
  // step, and the audit trail reads as the system working correctly. Closing
  // the direct approve endpoint did not close that path; this does.
  app.post(
    '/accounts/:address/automation',
    enforcementLimit,
    authenticated,
    wrap(async (req, res) => {
      const address = String(req.params.address);
      const parsed = automationSchema.safeParse(req.body);
      if (!parsed.success) return fail(res, 400, 'level must be manual or notify');
      await deps.accounts.setAutomationLevel(address, parsed.data.level);
      await deps.audit.record(provenReviewer(req).address, 'automation_level_set', address, {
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
      const parsed = reviewRequestSchema.safeParse(req.body);
      if (!parsed.success) return fail(res, 400, 'reviewer is required');
      // Actor is 'api', not the caller's string. This endpoint is open, so a
      // caller-supplied actor would let anyone write audit entries attributed
      // to a name of their choosing. It is a claim, so it is stored as one.
      await deps.audit.record('api', 'review_requested', address, {
        requestedBy: parsed.data.reviewer,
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
      const [mirror, onChainStatus, onboardingState] = await Promise.all([
        deps.policyState.get(address),
        deps.contract.getStatus(address),
        deps.contract.getOnboardingState(address),
      ]);
      // onboardingState is not decoration: flag_and_freeze refuses to act
      // without an on-chain policy, so a 'not_onboarded' account cannot be
      // enforced against at all and must never render as merely 'active'.
      ok(res, { mirror, onChainStatus, onboardingState });
    }),
  );

  // Onboarding: write the account's policy on-chain. Without this the contract
  // has nothing to enforce against, which is why it requires a proven reviewer.
  app.post(
    '/accounts/:address/policy',
    enforcementLimit,
    authenticated,
    wrap(async (req, res) => {
      const caller = options.enforcementAddress;
      if (!caller) return fail(res, 503, 'enforcement key is not configured; cannot set policy');

      const address = String(req.params.address);
      const parsed = policySchema.safeParse(req.body);
      if (!parsed.success) return fail(res, 400, parsed.error.issues[0]?.message ?? 'invalid');

      const reviewer = provenReviewer(req);
      const onChainTx = await deps.contract.setPolicy(caller, address, parsed.data);
      await deps.audit.record(reviewer.address, 'policy_set', address, {
        onChainTx,
        policy: parsed.data,
      });
      ok(res, { onChainTx, policy: parsed.data });
    }),
  );

  /**
   * Release a frozen account.
   *
   * BOUNDARY: this service cannot manufacture an approval. Each entry in
   * `approvals` must be a SorobanAuthorizationEntry an approver's own wallet
   * signed for this exact invocation; we validate and pay, nothing more. See
   * the report: no endpoint yet hands an approver the preimage to sign, so this
   * path is sound but not currently reachable end-to-end.
   */
  app.post(
    '/accounts/:address/unfreeze',
    enforcementLimit,
    authenticated,
    wrap(async (req, res) => {
      const address = String(req.params.address);
      const parsed = unfreezeSchema.safeParse(req.body);
      if (!parsed.success) return fail(res, 400, parsed.error.issues[0]?.message ?? 'invalid');

      const reviewer = provenReviewer(req);
      const onChainTx = await deps.contract.unfreeze(address, parsed.data.approvals);
      await deps.audit.record(reviewer.address, 'unfreeze_submitted', address, {
        onChainTx,
        // The approvers, never their signatures.
        approvers: parsed.data.approvals.map((approval) => approval.approver),
      });
      ok(res, { onChainTx });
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

  // Approve is the one path to an on-chain freeze. Identity is proven, never
  // asserted: `provenReviewer` is the only source of the actor recorded here.
  app.post(
    '/flags/:id/approve',
    enforcementLimit,
    authenticated,
    wrap(async (req, res) => {
      const parsed = reviewSchema.safeParse(req.body);
      if (!parsed.success) return fail(res, 400, parsed.error.issues[0]?.message ?? 'invalid');

      const reviewer = provenReviewer(req);
      const result = await deps.review.approve(
        Number(req.params.id),
        reviewer.address,
        parsed.data.note ?? null,
      );
      if (!result) return fail(res, 409, 'flag not found or already resolved');

      const outcome = await enforceAssets(
        deps,
        result.flag.account,
        result.onChainTx,
        reviewer.address,
      );
      // `outcome` rides along rather than replacing the old shape: a freeze that
      // bound nothing must not render identically to one that bound everything.
      ok(res, { ...result, outcome });
    }),
  );

  app.post(
    '/flags/:id/dismiss',
    enforcementLimit,
    authenticated,
    wrap(async (req, res) => {
      const parsed = reviewSchema.safeParse(req.body);
      if (!parsed.success) return fail(res, 400, parsed.error.issues[0]?.message ?? 'invalid');

      const reviewer = provenReviewer(req);
      const flag = await deps.review.dismiss(
        Number(req.params.id),
        reviewer.address,
        parsed.data.note ?? null,
      );
      if (!flag) return fail(res, 409, 'flag not found or already resolved');
      ok(res, flag);
    }),
  );

  // ----- denylist -----
  //
  // GATED. The denylist is not advisory metadata — it is an enforcement input.
  // A denylisted counterparty scores 100, which alone clears the >=95
  // auto-freeze bar, so writing here is equivalent to arming a freeze against
  // anyone who transacts with that address. It is exactly as privileged as
  // approving a flag and is gated identically.
  app.post(
    '/denylist',
    enforcementLimit,
    authenticated,
    wrap(async (req, res) => {
      const parsed = denylistSchema.safeParse(req.body);
      if (!parsed.success) return fail(res, 400, parsed.error.issues[0]?.message ?? 'invalid');
      await deps.denylist.add(parsed.data.address, parsed.data.reason);
      await deps.audit.record(
        provenReviewer(req).address,
        'denylist_added',
        parsed.data.address,
        { reason: parsed.data.reason },
      );
      ok(res, parsed.data);
    }),
  );

  // Gated for the mirror-image reason: removing an entry silently lowers the
  // score of a counterparty already judged dangerous.
  app.delete(
    '/denylist/:address',
    authenticated,
    wrap(async (req, res) => {
      const address = String(req.params.address);
      await deps.denylist.remove(address);
      await deps.audit.record(provenReviewer(req).address, 'denylist_removed', address, {});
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
