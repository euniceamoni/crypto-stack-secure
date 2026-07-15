import type { Request, Response, NextFunction, RequestHandler } from 'express';
import type { AuthenticatedReviewer } from '../types.js';
import type { SessionTokens } from './token.js';

/**
 * Reviewer authentication for the enforcement endpoints.
 *
 * Two distinct gates, deliberately not collapsed into one:
 *   401 — we do not know who you are (no/invalid/expired session token).
 *   403 — we know exactly who you are, and you are not a reviewer.
 * Collapsing them would render a revoked reviewer's attempts indistinguishable
 * from an ordinary logged-out user, which is precisely the event an operator
 * most needs to see in the log.
 */

/**
 * The proven reviewer is stashed under a module-private symbol rather than a
 * plain `req.reviewer` property. A handler cannot reach it by guessing a name
 * or by having it overwritten from request input — it must import
 * `provenReviewer` from this module, which is the only accessor.
 */
const PROVEN_REVIEWER = Symbol('guardian.provenReviewer');

interface RequestWithReviewer extends Request {
  [PROVEN_REVIEWER]?: AuthenticatedReviewer;
}

export interface ReviewerAuthDeps {
  tokens: Pick<SessionTokens, 'verify'>;
  /**
   * Reviewer allowlist check. Injected as a predicate so this module does not
   * depend on the reviewers repository — the identity gate and the storage of
   * the allowlist are separate concerns and evolve separately.
   */
  isAuthorizedReviewer(address: string): Promise<boolean>;
}

function fail(res: Response, status: number, message: string): void {
  res.status(status).json({ success: false, data: null, error: message });
}

/**
 * Read the proven reviewer. Throws if the route was not guarded — a handler
 * that forgets the middleware fails loudly rather than acting unauthenticated.
 */
export function provenReviewer(req: Request): AuthenticatedReviewer {
  const reviewer = (req as RequestWithReviewer)[PROVEN_REVIEWER];
  if (!reviewer) {
    throw new Error('provenReviewer called on a route not guarded by requireReviewer');
  }
  return reviewer;
}

/**
 * Require a SEP-10-proven, allowlisted reviewer.
 *
 * CRITICAL: this middleware DELETES `body.reviewer` before calling `next()`.
 * The proven address must *replace* the caller-supplied name, not sit beside
 * it — leaving both readable means a handler can still be written (or later
 * refactored) to trust the attacker-controlled one, and the bug quietly
 * returns. Handlers must call `provenReviewer(req)`; there is no other source
 * of reviewer identity left to reach for.
 */
export function requireReviewer(deps: ReviewerAuthDeps): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    const token = bearerToken(req);
    if (!token) {
      fail(res, 401, 'authentication required');
      return;
    }

    let reviewer: AuthenticatedReviewer;
    try {
      reviewer = deps.tokens.verify(token);
    } catch {
      // Deliberately opaque: distinguishing "bad signature" from "expired"
      // tells an attacker which half of a forgery attempt landed.
      fail(res, 401, 'invalid or expired session');
      return;
    }

    deps
      .isAuthorizedReviewer(reviewer.address)
      .then((authorized) => {
        if (!authorized) {
          fail(res, 403, 'not an authorized reviewer');
          return;
        }
        (req as RequestWithReviewer)[PROVEN_REVIEWER] = reviewer;
        stripSuppliedReviewer(req);
        next();
      })
      // An allowlist lookup failure must surface as a 500, never as an admit.
      .catch(next);
  };
}

function bearerToken(req: Request): string | null {
  const header = req.headers.authorization;
  if (!header) return null;
  const [scheme, value] = header.split(' ');
  if (scheme?.toLowerCase() !== 'bearer' || !value) return null;
  return value;
}

/** Remove any caller-asserted reviewer identity from the request body. */
function stripSuppliedReviewer(req: Request): void {
  const body: unknown = req.body;
  if (typeof body === 'object' && body !== null && 'reviewer' in body) {
    delete (body as Record<string, unknown>).reviewer;
  }
}
