# Testnet Deployment — Guardian Contract

| Field | Value |
|-------|-------|
| Network | Stellar Testnet (`Test SDF Network ; September 2015`) |
| Contract ID | `CCCTWXPVGTN7KYTEG3XI2FQ33QTY7K2JUGTWBNIGNBJFGDDV3ANU6LOI` |
| Admin (enforcement service) | `GDZXJVHBAH4A77THBFCNVMZYAEBNPY7SIPHDGL5YZL4HA5LDGIDCIIUZ` |
| Explorer | [stellar.expert](https://stellar.expert/explorer/testnet/contract/CCCTWXPVGTN7KYTEG3XI2FQ33QTY7K2JUGTWBNIGNBJFGDDV3ANU6LOI) |
| soroban-sdk | 26.1.0, target `wasm32v1-none` |
| Deployed | 2026-07-08 (hardened; Phase 7) |

> The original Phase-1 deployment `CCYST7UP…` is superseded by the hardened
> build above, which blocks frozen-account owners from rewriting their own
> unfreeze policy (see [../security-review.md](../security-review.md), GRD-1).

Keys are stored as local stellar-cli identities (`guardian-deployer`, `guardian-alice`),
never in this repository.

## Manual CLI verification (2026-07-08)

All performed against the live Testnet contract:

| Step | Call | Result |
|------|------|--------|
| Policy set by owner | `set_policy` (alice, max 1000 XLM, 1-of-1 unfreeze) | ✅ `policy_set` event |
| Read-back | `get_policy` / `get_status` | ✅ round-trips, status `Active` |
| Normal tx | `check_transaction` 500 XLM | ✅ `Allow` (0) |
| Oversized tx | `check_transaction` 9990 XLM | ✅ `Review` (1) |
| Freeze by admin | `flag_and_freeze` | ✅ `account_flagged` + `account_frozen` events, status `Frozen` |
| Tx while frozen | `check_transaction` | ✅ `Deny` (2) |
| Freeze by non-admin | `flag_and_freeze` from alice | ✅ rejected (auth failure) |
| Multi-sig unfreeze | `unfreeze` signed by approver | ✅ `account_unfrozen` event, status `Active` |

## Redeploying

```bash
cd contracts
cargo build --target wasm32v1-none --release
stellar contract deploy \
  --wasm target/wasm32v1-none/release/guardian.wasm \
  --source guardian-deployer --network testnet \
  -- --admin $(stellar keys address guardian-deployer)
```

## Phase 4 end-to-end verification (2026-07-08)

Live loop exercised on Testnet with the backend service running:

1. `guardian-alice` monitored via `POST /accounts`; `guardian-mallory`
   denylisted via `POST /denylist`.
2. Real 100 XLM payment alice → mallory submitted with stellar-cli
   (tx `af62162b…`).
3. Listener ingested it within one poll cycle; scoring engine produced
   score 100 / tier high (denylist + new counterparty) → pending flag.
4. Human approval via `POST /flags/1/approve` → admin-signed
   `flag_and_freeze` on-chain; status `Frozen` confirmed via CLI and API.
5. Appeal: approver-signed `unfreeze` via CLI → `account_unfrozen` event
   → mirror back to `active` within one poll cycle.
6. Full audit trail: account_added, denylist_added, tx_scored,
   flag_created, freeze_approved, and every contract event.
