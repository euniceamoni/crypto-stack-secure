# Guardian — Transaction Monitoring & Fraud Enforcement on Stellar

Guardian watches Stellar accounts and Soroban contract activity in real time, scores
transactions for fraud risk, and enforces graduated protective actions — from alerting,
to requiring additional multi-sig approval, to freezing assets — using Stellar's native
account/asset controls plus a custom Soroban policy contract.

**Network:** Stellar **Testnet** only. Mainnet is out of scope until explicitly enabled.

## Design principles

1. **A false positive that freezes legitimate funds is the worst-case failure.**
   Enforcement defaults to manual human approval; automation is opt-in and gated.
2. **No silent enforcement.** Every state-changing action (freeze, unfreeze, policy
   change) emits a Soroban event — the on-chain audit trail is a core feature.
3. **Native controls first.** Stellar multi-sig and `AUTH_REQUIRED`/`AUTH_REVOCABLE`
   asset flags are preferred over custom custody logic.
4. **Decoupled layers.** The rules engine and enforcement bridge evolve without
   contract redeploys.

## Repository layout

```
contracts/   Soroban smart contracts (Rust) — Guardian policy contract
backend/     Listener, risk scoring engine, enforcement bridge (TypeScript)
dashboard/   Next.js dashboard — review queue, policy config, audit log
docs/        Architecture, threat model, runbooks
```

## Architecture

```
Stellar Testnet
   │
   ├── Guardian Policy Contract (Soroban)      contracts/guardian
   ├── Off-chain Listener Service              backend/src/listener
   ├── Risk Scoring Engine (rule-based v1)     backend/src/scoring
   ├── Enforcement Bridge (manual-first)       backend/src/enforcement
   └── Dashboard                               dashboard/
```

## Prerequisites

- Rust (stable) with the `wasm32-unknown-unknown` target
- [stellar-cli](https://developers.stellar.org/docs/tools/cli) (`cargo install --locked stellar-cli`)
- Node.js ≥ 20
- PostgreSQL ≥ 14 (backend storage)

## Local setup

```bash
# 1. Contracts — build and test
cd contracts
cargo test
stellar contract build

# 2. Backend
cd backend
npm install
cp .env.example .env      # fill in DB + RPC config
npm run migrate
npm run dev

# 3. Dashboard
cd dashboard
npm install
npm run dev
```

## Deploying the Guardian contract to Testnet

```bash
# One-time: create and fund a deployer identity via Friendbot
stellar keys generate guardian-deployer --network testnet --fund

cd contracts
stellar contract build
stellar contract deploy \
  --wasm target/wasm32-unknown-unknown/release/guardian.wasm \
  --source guardian-deployer \
  --network testnet
```

The printed contract ID goes into `backend/.env` as `GUARDIAN_CONTRACT_ID`.

## Build phases

| Phase | Scope | Status |
|-------|-------|--------|
| 0 | Monorepo scaffold, CI, Testnet accounts | 🚧 |
| 1 | Guardian Soroban contract + tests + Testnet deploy | ⏳ |
| 2 | Off-chain listener + Postgres storage | ⏳ |
| 3 | Rule-based risk scoring engine | ⏳ |
| 4 | Enforcement bridge (manual approval first) | ⏳ |
| 5 | Dashboard | ⏳ |
| 6 | Gated automation | ⏳ |
| 7 | Hardening, threat model, Mainnet pilot plan | ⏳ |
