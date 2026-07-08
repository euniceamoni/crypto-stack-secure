import type { ObservedTransaction } from '../types.js';

/**
 * Subset of Horizon payment-operation records Guardian consumes.
 * `transaction` is present when the request used `join=transactions`.
 */
export interface HorizonPaymentRecord {
  id: string;
  paging_token: string;
  transaction_hash: string;
  transaction_successful: boolean;
  type: string;
  created_at: string;
  asset_type?: string | undefined;
  asset_code?: string | undefined;
  asset_issuer?: string | undefined;
  from?: string | undefined;
  to?: string | undefined;
  amount?: string | undefined;
  funder?: string | undefined;
  account?: string | undefined;
  starting_balance?: string | undefined;
  transaction?: { memo?: string; ledger?: number } | undefined;
}

/** Ledger sequence from a TOID-style operation id (ledger in the high 32 bits). */
function ledgerFromOpId(opId: string): number {
  return Number(BigInt(opId) >> 32n);
}

function assetName(record: HorizonPaymentRecord): string {
  if (!record.asset_type || record.asset_type === 'native') return 'native';
  return `${record.asset_code}:${record.asset_issuer}`;
}

/**
 * Normalize a Horizon payment/create_account record into an
 * ObservedTransaction for `monitoredAccount`. Returns null for records
 * that should not be ingested (failed, self-payment, unrelated, unsupported).
 */
export function mapPayment(
  record: HorizonPaymentRecord,
  monitoredAccount: string,
): ObservedTransaction | null {
  if (!record.transaction_successful) return null;

  let from: string | undefined;
  let to: string | undefined;
  let amount: string | undefined;
  let asset: string;

  if (record.type === 'payment') {
    from = record.from;
    to = record.to;
    amount = record.amount;
    asset = assetName(record);
  } else if (record.type === 'create_account') {
    from = record.funder;
    to = record.account;
    amount = record.starting_balance;
    asset = 'native';
  } else {
    return null;
  }

  if (!from || !to || !amount) return null;
  if (from === to) return null;

  const isIncoming = to === monitoredAccount;
  const isOutgoing = from === monitoredAccount;
  if (!isIncoming && !isOutgoing) return null;

  return {
    txHash: record.transaction_hash,
    opId: record.id,
    account: monitoredAccount,
    counterparty: isIncoming ? from : to,
    direction: isIncoming ? 'in' : 'out',
    asset,
    amount,
    memo: record.transaction?.memo ?? null,
    ledger: record.transaction?.ledger ?? ledgerFromOpId(record.id),
    occurredAt: new Date(record.created_at),
  };
}
