# Guardian Contract — Security Review

Scope: `contracts/guardian` (Soroban policy contract). Review date 2026-07-08,
against soroban-sdk 26.1.0. This is an internal review, not a substitute for a
third-party audit before any Mainnet deployment.

## Method

- Manual review of every state-changing entrypoint for authorization, state
  invariants, and arithmetic safety.
- Adversarial modeling of the freeze/unfreeze lifecycle from the perspective of
  a compromised account key and a malicious admin.
- All findings reproduced as failing tests before fixing (TDD), then verified
  on Testnet.

## Findings

### GRD-1 — Frozen owner could rewrite its own unfreeze policy (HIGH) — FIXED

**Before:** `set_policy` allowed `caller == account` unconditionally. A frozen
account's owner could call `set_policy` to replace `approvers` and
`unfreeze_threshold` with a key they control, then call `unfreeze` — defeating
the freeze entirely. Because a freeze is precisely the response to a suspected
compromised key, this let the attacker undo enforcement.

**Failure scenario:** admin freezes account A on fraud suspicion → attacker
(holding A's key) calls `set_policy(A, A, { approvers: [attacker], threshold: 1 })`
→ attacker calls `unfreeze(A, [attacker])` → funds move freely.

**Fix:** while `status == Frozen`, only the admin may edit the policy. Owner
edits return `AlreadyFrozen`. Admin edits still work (e.g. to correct an
approver set) and do not change status.
Tests: `frozen_account_owner_cannot_rewrite_policy`,
`admin_can_still_set_policy_while_frozen`. Verified on Testnet (error `#7`).

## Reviewed and accepted

| Area | Assessment |
|------|------------|
| **Authorization** | `set_policy` gated to owner-or-admin; `flag_and_freeze` admin-only (`admin.require_auth()`); `unfreeze` requires each approver to `require_auth()`. All enforced by the host, not by passed-in addresses. |
| **Multi-sig unfreeze** | Distinct configured approvers only; duplicates and non-approvers rejected (`InvalidApprover`) *before* any auth prompt; count must meet `unfreeze_threshold`. No threshold-bypass path found. |
| **Integer overflow** | `overflow-checks = true` in the release profile. Amounts are `i128`; `check_transaction` only compares, never accumulates. Policy amounts validated `> 0`. |
| **Reentrancy** | No cross-contract calls during state mutation; storage writes complete before events publish. Soroban's model plus this ordering leaves no reentrancy surface. |
| **List bounds** | `allowed_counterparties` and `approvers` capped (`MAX_ALLOWED_COUNTERPARTIES`, `MAX_APPROVERS`) to bound entry size and `check_transaction` cost. |
| **Storage TTL** | Persistent entries extend TTL on every write, preventing silent expiry of live policies/status. |
| **Event completeness** | Every state change emits a typed event (`policy_set`, `account_flagged`, `account_frozen`, `account_unfrozen`). No silent enforcement path exists. |

## Residual risks (documented, not code bugs)

- **Admin key compromise.** The admin can freeze any onboarded account and edit
  any policy. Mitigation is operational: the admin key must be a multi-sig or
  HSM-backed account in production, never the single service key used on Testnet.
  A compromised admin cannot *move* funds (the contract has no custody), only
  freeze/flag — the blast radius is denial-of-service, not theft.
- **Freeze scope.** `flag_and_freeze` records status in the Guardian contract;
  it does not itself seize a classic asset. Enforcement of the freeze against a
  specific asset relies on that asset using `AUTH_REVOCABLE` with the Guardian
  admin as issuer/authorizer, or on the account's own signer configuration. This
  is a deployment-time integration, covered in the threat model.
- **No on-chain rate limit on freezes.** A compromised admin could mass-freeze.
  Off-chain automation is gated (Phase 6), but the contract itself does not cap
  freeze frequency. Acceptable for the pilot; revisit before broad Mainnet use.

# Off-chain service review (backend)

Scope: `backend/` (the Express API, SEP-10 auth, enforcement bridge, and the
contract-events listener). Review date 2026-07-15. This section is separate from
the contract review above, which remains valid — these findings concern the
off-chain service, where the contract's own guarantees do not reach. Same method
as above: each finding reproduced as a failing test before the fix.

## GRD-2 — API had no authentication; the reviewer was a caller-supplied string (CRITICAL) — FIXED

**Before:** every state-changing endpoint accepted a free-text `reviewer` field
in the request body and recorded it as the actor. `curl -d '{"reviewer":"anyone"}'
.../flags/:id/approve` triggered a real on-chain freeze, and the audit log
faithfully recorded the attacker's chosen name. Authority was asserted by the
caller, not proven — so there was no authenticated identity anywhere in the
enforcement path, and the audit trail was actively misleading.

**Failure scenario:** an unauthenticated attacker calls `approve` (or `dismiss`,
`automation`, `denylist`) with any `reviewer` string → the freeze lands and the
audit entry attributes it to a name the attacker picked → the log reads as the
system working correctly.

**Fix:** reviewers now authenticate with SEP-10 (`GET /auth/challenge` →
`POST /auth/verify`), proving control of a Stellar key by signing a server-minted,
sequence-0 challenge; the proven address must additionally be on the reviewer
allowlist (`reviewers` table, migration `0002_enforcement_capability.sql`).
`requireReviewer` returns 401 for an unproven caller and 403 for a proven but
non-allowlisted one, deliberately kept distinct so a revoked reviewer's attempt
is visible. The middleware **strips any caller-supplied `reviewer` field** and
stashes the proven identity under a module-private symbol; handlers read it only
via `provenReviewer(req)`, so the asserted name can no longer be trusted even by a
later refactor.
Files: `backend/src/auth/sep10.ts`, `backend/src/auth/middleware.ts`,
`backend/src/auth/token.ts`, `backend/src/auth/rateLimit.ts`,
`backend/src/api/server.ts`.
Tests: `an unauthenticated approve is rejected with 401 and never reaches the
contract`, `a forged session token is rejected with 401`, `a proven but
non-allowlisted reviewer is rejected with 403, not 401`, `strips a caller-supplied
reviewer field from the body`, `challenge -> sign -> verify -> token round trip
yields a usable session`.

## GRD-3 — Indirect unauthenticated path to a freeze via automation + denylist (CRITICAL) — FIXED

**Before:** gating only the direct `approve` endpoint left two enforcement
*inputs* open. `POST /accounts/:address/automation` and `POST /denylist` were
unauthenticated, and both feed the automatic freeze path: a denylisted
counterparty scores 100, and a `notify` account auto-freezes at score ≥ 95, with
Guardian's own admin key signing the freeze. So authentication on `approve` alone
did not close the loop.

**Failure scenario:** attacker sets an account to `notify` (open automation
endpoint) → adds a counterparty the victim transacts with to the denylist (open
denylist endpoint) → the next such payment scores 100, clears the ≥ 95 bar, and is
auto-frozen → no credentials at any step, and the audit trail reads as normal
operation.

**Fix:** `automation`, `denylist` add/remove, and account add/remove are now gated
by the same `requireReviewer` middleware and the enforcement rate limiter. Every
input capable of arming or steering an automatic freeze is treated as exactly as
privileged as approving one.
File: `backend/src/api/server.ts`.
Tests: `arming automation requires a proven reviewer`, `a proven but
non-allowlisted address cannot arm automation`, `writing the denylist requires a
proven reviewer`, `clearing the denylist requires a proven reviewer`.

## GRD-4 — Structuring detection silently disabled by a broken policy mirror (HIGH) — FIXED

**Before:** on a `policy_set` contract event the listener called `markSynced()`,
which wrote only `synced_at` and left every policy column NULL — nothing else
populated them, so `policy_state.max_tx_amount` was NULL in production
permanently. The structuring rule returns early on a null ceiling
(`backend/src/scoring/rules/structuring.ts`), so one of the five advertised
heuristics could never fire, while `synced_at` simultaneously claimed the mirror
was current. A detection gap that presents as healthy is the off-chain analogue of
an advisory freeze presenting as binding.

**Failure scenario:** operator sets an on-chain policy with a per-tx ceiling → the
event fires and the mirror records only a timestamp → an attacker structures
payments just under the (unmirrored) ceiling → the structuring rule sees
`policyMaxAmount === null` and scores nothing → no flag, and the dashboard shows a
synced policy.

**Fix:** the `policy_set` handler now fetches the real policy from the chain and
upserts it into `policy_state`, converting stroops → display decimals across the
units boundary (see the `GuardianPolicy` units note in `backend/src/types.ts`). A
failed or empty read is **not** marked synced — it is recorded as
`policy_sync_failed` and retried on the next event, so detection degrades openly
rather than lying about freshness. `PolicySource` is a required dependency, turning
an unwired mirror into a compile error. Structuring therefore fires only once a
policy is set *and* mirrored, and an un-onboarded account is reported as such
(`OnboardingState`) rather than looking healthy.
Files: `backend/src/listener/guardianEvents.ts`,
`backend/src/enforcement/guardianContract.ts` (`getTypedPolicy`),
`backend/src/types.ts`.
Tests: `policy_set event stores the actual on-chain policy, not just a timestamp`,
`an unreadable policy is not recorded as synced`, `a failed policy fetch is
recorded rather than swallowed`.

## Off-chain residual risks (documented, not code bugs)

- **Advisory freezes.** The service can only *bind* a freeze on an asset Guardian
  issues itself against an `AUTH_REVOCABLE` issuer (`ISSUER_SECRET_KEYS`). For
  third-party assets (e.g. USDC) and native XLM, a freeze is advisory: recorded
  on-chain, but the funds can still move. `AssetEnforcer` derives this from the
  chain per freeze and reports `fullyBinding: false`; it is never inferred from
  config. See `backend/src/enforcement/assetEnforcer.ts`.
- **In-memory SEP-10 nonce store.** `InMemoryNonceStore` does not survive a
  restart or coordinate across processes, so a restart or a second replica
  re-opens the replay window for the lifetime of an unexpired challenge (~5 min).
  Replace with a DB- or Redis-backed `NonceStore` before running more than one
  instance. Documented in `backend/src/auth/sep10.ts`.
- **SEP-10 authenticates the master key only.** Accounts whose signing authority
  has been moved to other signers, or raised above threshold, are not supported
  (`readAndVerifySignatures`). Revisit with `verifyChallengeTxThreshold` if
  reviewer accounts need custom signer setups.
- **Unfreeze is not reachable end-to-end.** The `unfreeze` client + API + a
  dashboard panel exist, but no endpoint yet mints the invocation preimage an
  approver's wallet must sign, so dashboard signing is intentionally disabled.
  Release must currently be driven via the CLI. This is a missing capability, not
  a vulnerability, but it means the multi-sig release path is unverified from the
  console.
