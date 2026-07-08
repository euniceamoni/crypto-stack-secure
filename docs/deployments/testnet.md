# Testnet Deployment — Guardian Contract

| Field | Value |
|-------|-------|
| Network | Stellar Testnet (`Test SDF Network ; September 2015`) |
| Contract ID | `CCYST7UPSAYLSQQ6BUQKMGCA56HZMKLIRCJCX6Z766QT4DG7CVAWWZXT` |
| Admin (enforcement service) | `GDZXJVHBAH4A77THBFCNVMZYAEBNPY7SIPHDGL5YZL4HA5LDGIDCIIUZ` |
| Deploy tx | [`a80b0604…`](https://stellar.expert/explorer/testnet/tx/a80b0604278e91be665e5e17fe2c822b3a39a2ba2371964258b2e9d866efa73f) |
| Explorer | [stellar.expert](https://stellar.expert/explorer/testnet/contract/CCYST7UPSAYLSQQ6BUQKMGCA56HZMKLIRCJCX6Z766QT4DG7CVAWWZXT) |
| soroban-sdk | 26.1.0, target `wasm32v1-none` |
| Deployed | 2026-07-08 |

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
