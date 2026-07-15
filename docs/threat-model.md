# Guardian — Threat Model

What Guardian defends, what it explicitly does not, and how it behaves when its
own components fail. Written for operators deciding whether and how to rely on it.

## System in one paragraph

Guardian watches Stellar accounts, scores each transaction for fraud risk, and
enforces graduated protective actions. Detection and scoring are **off-chain**
(listener + rules engine + Postgres). Enforcement authority is **on-chain**: a
Soroban contract holds each account's policy and status and emits an event for
every decision. Freezing is manual by default; automation is opt-in, gated, and
always leaves both an alert and an on-chain audit record.

## Assets we protect

1. **Monitored account balances** — the funds a fraud actor would try to move.
2. **The integrity of enforcement decisions** — that a freeze cannot be silently
   undone, and that every freeze/unfreeze is attributable and auditable.
3. **The audit trail itself** — the on-chain event log that proves what happened.

## Trust boundaries

| Boundary | Trusted? | Notes |
|----------|----------|-------|
| Stellar network / ledger | Yes | Source of truth for balances and contract state. |
| Guardian contract | Yes (after review) | On-chain, auditable, reviewed (see [security-review.md](./security-review.md)). |
| Admin / enforcement key | Semi | Can freeze and edit policy, **cannot move funds**. Must be multi-sig/HSM in production. |
| Off-chain services (listener, scorer, API) | No | Can be wrong, slow, or down. Never given custody. Their failure must be safe. |
| Account owner key | No | May be the compromised asset. Cannot self-unfreeze while frozen (GRD-1 fix). |
| Reviewer identity | Semi | A human gate on enforcement. Identity is **proven, not asserted**: reviewers authenticate via SEP-10 and must be on the allowlist; the caller-supplied `reviewer` field is stripped (GRD-2 fix). Approvals are audited to the proven address. |
| Unauthenticated API caller | No | Reaches only public reads and the self-asserted fast-track appeal. Every enforcement input — approve, dismiss, policy, automation, denylist, unfreeze — requires a bearer token (GRD-2/GRD-3). |

## Threats and mitigations

| # | Threat | Mitigation | Residual |
|---|--------|-----------|----------|
| T1 | Fraudulent outflow to a known-bad counterparty | Denylist rule → high score → freeze (manual or gated auto) | Detection lag of one poll cycle (~5s) |
| T2 | Sudden large drain vs. account norm | Size-anomaly rule (p95-relative) | Needs history; thin-history accounts under-covered |
| T3 | Structuring under a policy limit | Structuring rule over a rolling window | Attacker can slow below the window |
| T4 | Compromised account key unfreezes itself | GRD-1: frozen owners cannot rewrite policy; unfreeze needs distinct configured approvers | Approver keys must be held separately from the account key |
| T5 | False positive freezes legitimate funds | Manual approval default; conservative auto bar (≥95); fast-track appeal + multi-sig unfreeze | Human review latency; set an SLA |
| T6 | Silent/unattributable enforcement | Every state change emits a typed on-chain event; API mirrors to audit_log | Trust in event completeness (reviewed) |
| T7 | Admin key compromise | Contract has no custody (freeze-only blast radius); require multi-sig admin in prod | Mass-freeze DoS possible until admin rotated |
| T8 | Listener replays / double-ingests | Idempotent ingestion on `(op_id, account)`; cursor resumption | — |
| T9 | Unauthenticated caller triggers/arms a freeze via the API | SEP-10 + allowlist on every enforcement endpoint; `automation` and `denylist` gated so the indirect auto-freeze path is closed (GRD-2/GRD-3) | Reviewer key custody; in-memory nonce store re-opens a ~5-min replay window across restarts/replicas |
| T10 | Structuring evaded because the policy mirror is stale | `policy_set` mirrors the real policy; a failed read is recorded, not marked synced (GRD-4) | An un-onboarded account has structuring disabled by design (reported via `OnboardingState`) |

## What Guardian does NOT protect against

- **Theft via the admin key** is not possible (no custody), but **denial of
  service via the admin key is** — a compromised admin can mass-freeze. Protect
  the admin key accordingly.
- **On-ledger transactions that have already settled.** Stellar is final;
  Guardian cannot claw back a payment. It freezes *future* activity. The window
  between a transaction settling and a freeze taking effect is real exposure.
- **Sophisticated slow-drip fraud** tuned to stay under every window and
  threshold. The rules engine raises the cost of fraud; it does not make it
  impossible.
- **Fraud on accounts it does not monitor**, or assets whose issuer has not
  wired `AUTH_REVOCABLE` to the Guardian admin. A "freeze" of a fully
  decentralized asset the admin cannot authorize is advisory, not binding.
- **Correctness of the risk score.** Scores are heuristics, not proof. They
  route attention; a human (or the conservative auto-gate) decides.

## Failure modes — does monitoring fail open or closed?

This is the load-bearing operational question. Guardian is deliberately split so
each failure has a defined, safe behavior:

| Component down | Effect | Open or closed? |
|----------------|--------|-----------------|
| **Listener** | No new transactions ingested; no new scores or freezes | **Fails open** for *detection* (fraud during the outage is unseen) but **fails safe** for *enforcement* (no erroneous freezes). Existing freezes stay in force on-chain regardless. |
| **Scoring engine** | Same as listener — no new flags | Fail-open detection; deterministic and side-effect-free, so a crash cannot mis-enforce. |
| **Postgres** | Listener/API error out; no ingestion, no reviews | Detection stops; **on-chain state is unaffected** — the chain, not the DB, is authoritative. |
| **API / dashboard** | No new human reviews or config changes | Pending flags wait; nothing auto-resolves. Enforcement state frozen-in-place. |
| **Soroban RPC** | Freezes/unfreezes cannot be submitted | Auto-freeze **falls back to a pending human review** (never silently dropped); manual approval retries when RPC returns. |
| **Guardian contract** | N/A — immutable once deployed | The audit trail and existing freezes persist on-ledger. |

**Design stance:** detection fails *open* (missed fraud during an outage is
recoverable once caught up via cursor replay), while enforcement fails *closed /
safe* (no component failure can produce a freeze that wasn't a real decision, and
no failure can silently unfreeze). This ordering follows directly from the
project's worst-case principle: **a false freeze of legitimate funds is worse
than a missed detection**, because the former is an active harm and the latter is
recoverable.

**Recovery:** the listener resumes from its persisted cursor, re-ingesting every
transaction observed during the outage and scoring it; the contract-events
listener replays on-chain history into the mirror. No decisions are lost, only
delayed.

## Pre-Mainnet checklist

Before any Mainnet pilot (small account set, conservative policies, manual
approval retained even where automation exists):

- [ ] Third-party audit of the Guardian contract.
- [ ] Admin key is multi-sig or HSM-backed, not a single service key.
- [ ] Every protected asset's `AUTH_REVOCABLE` integration verified end-to-end,
      or the freeze scope documented as advisory for that asset. *Partially
      addressed:* `AssetEnforcer` (`backend/src/enforcement/assetEnforcer.ts`)
      now derives binding-vs-advisory from the chain on every freeze and reports
      `fullyBinding`, so an advisory freeze cannot present as binding. What
      remains is operational: confirm, per asset, which side of that line it
      falls on, and that `ISSUER_SECRET_KEYS` covers the assets that must bind.
- [ ] Review SLA defined and staffed; fast-track appeal tested.
- [ ] Alerting verified (webhook reachable, on-call rota).
- [ ] Measured false-positive rate from Testnet acceptable at chosen thresholds.
- [ ] Explicit written approval to touch Mainnet funds.
