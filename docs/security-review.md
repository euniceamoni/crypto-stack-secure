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
