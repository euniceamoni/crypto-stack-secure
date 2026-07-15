/**
 * Reviewer session: the SEP-10 bearer token and the address it proved.
 *
 * WHAT THE CLIENT KNOWS. POST /auth/verify returns `{ token }` alone. The
 * proven address is not echoed back, and this module does not decode the token
 * to find it — the token's payload format is internal to the server (see
 * backend/src/auth/token.ts) and parsing it here would couple the console to an
 * encoding it has no business reading. Instead the address recorded is the one
 * the challenge was minted for. That is sound rather than convenient: a
 * challenge is pinned to a single account, and verification rejects a signature
 * from any other key, so if verify succeeded, that address is exactly what was
 * proven.
 *
 * Session expiry is not tracked here. The server sets it, enforces it on every
 * request, and answers 401 when it lapses; a client-side clock would only ever
 * be a second opinion about someone else's decision. `api.ts` clears the
 * session on 401, which is the single source of truth for "signed out".
 *
 * STORAGE DECISION: in-memory only (a module-scoped variable). Not a cookie,
 * not localStorage, not sessionStorage. Deliberate, and it costs the operator a
 * re-sign on every page reload. The reasoning:
 *
 * - COOKIE — rejected outright. The backend authenticates via an
 *   `Authorization: Bearer` header, which browsers never attach automatically;
 *   that is exactly what closes the CSRF vector. Putting the token in a cookie
 *   reopens it, because the browser would then send it on any cross-site
 *   request to the API origin. A cookie would only be defensible with httpOnly
 *   + SameSite + a CSRF token: strictly more machinery for strictly less
 *   safety than not using a cookie at all.
 *
 * - localStorage — rejected. Survives tab close and browser restart, so a token
 *   outlives the operator's attention on it, and any XSS on this origin reads
 *   it in one line. This token IS the reviewer until it expires: holding it
 *   lets someone freeze accounts while the audit log faithfully records the
 *   victim's address as the actor. That is the exact forgery SEP-10 was added
 *   to eliminate — persisting the proof to disk hands it back.
 *
 * - sessionStorage — rejected for the same read primitive. Tab-scoping shrinks
 *   the window, not the vulnerability; XSS in the tab reads it just as easily.
 *
 * - in-memory — chosen. Unreachable through any storage API, cleared by reload
 *   and tab close, never written anywhere it could be exfiltrated at rest. XSS
 *   with arbitrary code execution in this tab can still reach it — nothing in a
 *   browser survives that — but it must run *while the session is live* rather
 *   than harvest a token left behind.
 *
 * The token is never logged, never rendered, and never put in a URL.
 */

interface Session {
  token: string;
  /** The address proved to the server. Safe to render; not a client claim. */
  address: string;
}

let current: Session | null = null;

/** Subscribers are notified so every mounted component agrees on auth state. */
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

export function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function setSession(token: string, address: string): void {
  current = { token, address };
  notify();
}

export function clearSession(): void {
  current = null;
  notify();
}

/** The bearer token, for `api.ts` to attach. Callers must not log it. */
export function getToken(): string | null {
  return current?.token ?? null;
}

/**
 * The SEP-10-proven reviewer address, or null when not signed in. This is the
 * only identity the console is entitled to display as proven.
 */
export function getProvenAddress(): string | null {
  return current?.address ?? null;
}
