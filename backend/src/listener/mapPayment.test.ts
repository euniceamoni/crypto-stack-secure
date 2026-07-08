import { describe, expect, test } from 'vitest';
import { mapPayment, type HorizonPaymentRecord } from './mapPayment.js';

const ALICE = 'GDOZTGU25B6RPIEN7E36SI6FTOIF77TS5OY7J7FSYKMOMBNORGV72KJL';
const BOB = 'GDZXJVHBAH4A77THBFCNVMZYAEBNPY7SIPHDGL5YZL4HA5LDGIDCIIUZ';

// TOID for ledger 1000: 1000 * 2^32
const OP_ID_LEDGER_1000 = String(1000 * 2 ** 32);

function paymentRecord(overrides: Partial<HorizonPaymentRecord> = {}): HorizonPaymentRecord {
  return {
    id: OP_ID_LEDGER_1000,
    paging_token: OP_ID_LEDGER_1000,
    transaction_hash: 'deadbeef',
    transaction_successful: true,
    type: 'payment',
    created_at: '2026-07-08T10:00:00Z',
    asset_type: 'native',
    from: BOB,
    to: ALICE,
    amount: '250.0000000',
    ...overrides,
  };
}

describe('mapPayment', () => {
  test('maps an incoming native payment', () => {
    const tx = mapPayment(paymentRecord(), ALICE);

    expect(tx).toEqual({
      txHash: 'deadbeef',
      opId: OP_ID_LEDGER_1000,
      account: ALICE,
      counterparty: BOB,
      direction: 'in',
      asset: 'native',
      amount: '250.0000000',
      memo: null,
      ledger: 1000,
      occurredAt: new Date('2026-07-08T10:00:00Z'),
    });
  });

  test('maps an outgoing payment with issued asset', () => {
    const tx = mapPayment(
      paymentRecord({
        from: ALICE,
        to: BOB,
        asset_type: 'credit_alphanum4',
        asset_code: 'USDC',
        asset_issuer: 'GISSUER',
      }),
      ALICE,
    );

    expect(tx?.direction).toBe('out');
    expect(tx?.counterparty).toBe(BOB);
    expect(tx?.asset).toBe('USDC:GISSUER');
  });

  test('maps create_account as incoming funding', () => {
    const tx = mapPayment(
      paymentRecord({
        type: 'create_account',
        funder: BOB,
        account: ALICE,
        starting_balance: '10000.0000000',
        from: undefined,
        to: undefined,
        amount: undefined,
      }),
      ALICE,
    );

    expect(tx?.direction).toBe('in');
    expect(tx?.counterparty).toBe(BOB);
    expect(tx?.amount).toBe('10000.0000000');
    expect(tx?.asset).toBe('native');
  });

  test('prefers embedded transaction memo and ledger when joined', () => {
    const tx = mapPayment(
      paymentRecord({
        transaction: { memo: 'invoice 42', ledger: 2222 },
      }),
      ALICE,
    );

    expect(tx?.memo).toBe('invoice 42');
    expect(tx?.ledger).toBe(2222);
  });

  test('skips failed transactions', () => {
    expect(mapPayment(paymentRecord({ transaction_successful: false }), ALICE)).toBeNull();
  });

  test('skips self-payments', () => {
    expect(mapPayment(paymentRecord({ from: ALICE, to: ALICE }), ALICE)).toBeNull();
  });

  test('skips records not involving the monitored account', () => {
    expect(mapPayment(paymentRecord({ from: BOB, to: 'GSOMEONEELSE' }), ALICE)).toBeNull();
  });

  test('skips unsupported operation types', () => {
    expect(mapPayment(paymentRecord({ type: 'manage_offer' }), ALICE)).toBeNull();
  });
});
