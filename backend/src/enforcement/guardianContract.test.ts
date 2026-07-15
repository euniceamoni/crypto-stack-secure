import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  Account,
  Address,
  Keypair,
  Networks,
  authorizeEntry,
  nativeToScVal,
  scValToNative,
  xdr,
  type Operation,
  type Transaction,
} from '@stellar/stellar-sdk';
import { GuardianContractClient, type GuardianContractConfig } from './guardianContract.js';
import type { GuardianPolicy, UnfreezeApproval } from '../types.js';

const rpcStub = vi.hoisted(() => ({
  simulateTransaction: vi.fn(),
  getAccount: vi.fn(),
  prepareTransaction: vi.fn(),
  sendTransaction: vi.fn(),
  getTransaction: vi.fn(),
}));

// Only rpc.Server is faked. nativeToScVal/scValToNative/authorizeEntry stay
// real so these tests assert the exact encoding the chain would see, rather
// than a mock's idea of it.
vi.mock('@stellar/stellar-sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@stellar/stellar-sdk')>();
  class FakeServer {
    simulateTransaction = rpcStub.simulateTransaction;
    getAccount = rpcStub.getAccount;
    prepareTransaction = rpcStub.prepareTransaction;
    sendTransaction = rpcStub.sendTransaction;
    getTransaction = rpcStub.getTransaction;
  }
  return { ...actual, rpc: { ...actual.rpc, Server: FakeServer } };
});

const CONTRACT_ID = 'CADQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQP5KR';
const OTHER_CONTRACT_ID = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';
const ALICE = 'GA3OXPHHAXG6THSRGFN7L6HZORN7BYWPBJRX4JWBULWSJPSKDKKCBXGW';
const ADMIN_SECRET = 'SAZBUYNAMIMXFRYLKRTRPI3VAWWHBJEI554BFXMFNKEGWWFYZLNRDQKK';
const ADMIN = 'GAX7TAHGDODCBN4H6JHZTQAZSENUZQPPQKWQVWFZZQIQQ64PYQ6DJMPN';
const APPROVER_1 = Keypair.fromSecret('SA2Z76XZRDRAKOLANBHNG4CZAJJHZJOY3ZXM3H3Q4SZEUG3YXW7M64K7');
const APPROVER_2 = Keypair.fromSecret('SC3CES55GIP4JLFWBIKQJD4BHR3YMQG7I7YKY2MD4FER4MLKHKWBX2M3');

const TX_HASH = 'b4d1e5e5c0ffee00';
const POLL_INTERVAL_MS = 1000;
/** Guardian's PolicyNotFound (types.rs Error = 4), as the RPC reports it. */
const POLICY_NOT_FOUND_ERROR =
  'host invocation failed\n\nCaused by:\n    HostError: Error(Contract, #4)';

function client(overrides: Partial<GuardianContractConfig> = {}): GuardianContractClient {
  return new GuardianContractClient({
    rpcUrl: 'https://rpc.example/soroban',
    networkPassphrase: Networks.TESTNET,
    contractId: CONTRACT_ID,
    secretKey: ADMIN_SECRET,
    ...overrides,
  });
}

function policy(): GuardianPolicy {
  return {
    maxTxAmount: '1000.0000000',
    allowlistMode: true,
    allowedCounterparties: [ALICE],
    approvers: [APPROVER_1.publicKey(), APPROVER_2.publicKey()],
    unfreezeThreshold: 2,
  };
}

function simulationSuccess(retval: xdr.ScVal) {
  return { transactionData: {}, result: { retval } };
}

/** Drives a submit() through its poll loop without waiting on real time. */
async function settle<T>(promise: Promise<T>): Promise<T> {
  let done = false;
  const marker = promise.then(
    () => {
      done = true;
    },
    () => {
      done = true;
    },
  );
  while (!done) {
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
  }
  await marker;
  return promise;
}

/** The args the client handed to the chain for its single invocation. */
function submittedArgs(): xdr.ScVal[] {
  const tx = rpcStub.prepareTransaction.mock.calls[0]?.[0] as Transaction;
  const op = tx.operations[0] as Operation.InvokeHostFunction;
  return op.func.invokeContract().args();
}

function submittedAuth(): xdr.SorobanAuthorizationEntry[] {
  const tx = rpcStub.prepareTransaction.mock.calls[0]?.[0] as Transaction;
  const op = tx.operations[0] as Operation.InvokeHostFunction;
  return op.auth ?? [];
}

/**
 * Produces what an approver's wallet would produce: a SorobanAuthorizationEntry
 * for this exact invocation, signed by the approver's own key.
 */
async function signedApproval(
  approver: Keypair,
  account: string,
  approvers: string[],
  contractId: string = CONTRACT_ID,
  functionName: string = 'unfreeze',
): Promise<UnfreezeApproval> {
  const entry = new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({
        address: new Address(approver.publicKey()).toScAddress(),
        nonce: xdr.Int64.fromString('42'),
        signatureExpirationLedger: 0,
        signature: xdr.ScVal.scvVoid(),
      }),
    ),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        new xdr.InvokeContractArgs({
          contractAddress: new Address(contractId).toScAddress(),
          functionName,
          args: [
            nativeToScVal(account, { type: 'address' }),
            nativeToScVal(approvers, { type: 'address' }),
          ],
        }),
      ),
      subInvocations: [],
    }),
  });
  const signed = await authorizeEntry(entry, approver, 1000, Networks.TESTNET);
  return { approver: approver.publicKey(), signedXdr: signed.toXDR('base64') };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  rpcStub.getAccount.mockResolvedValue(new Account(ADMIN, '0'));
  rpcStub.prepareTransaction.mockImplementation(async (tx: Transaction) => tx);
  rpcStub.sendTransaction.mockResolvedValue({ status: 'PENDING', hash: TX_HASH });
  rpcStub.getTransaction.mockResolvedValue({ status: 'SUCCESS' });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('GuardianContractClient.setPolicy', () => {
  test('encodes the Policy struct as the contract expects and returns the tx hash', async () => {
    const hash = await settle(client().setPolicy(ADMIN, ALICE, policy()));

    expect(hash).toBe(TX_HASH);
    const args = submittedArgs();
    expect(args).toHaveLength(3);
    expect(scValToNative(args[0] as xdr.ScVal)).toBe(ADMIN);
    expect(scValToNative(args[1] as xdr.ScVal)).toBe(ALICE);
    expect(scValToNative(args[2] as xdr.ScVal)).toEqual({
      max_tx_amount: 10_000_000_000n, // 1000 XLM in stroops, as i128
      allowlist_mode: true,
      allowed_counterparties: [ALICE],
      approvers: [APPROVER_1.publicKey(), APPROVER_2.publicKey()],
      unfreeze_threshold: 2,
    });
  });

  test('converts amounts via string math, never through a float', async () => {
    const huge = { ...policy(), maxTxAmount: '92233720368.5477580' };

    await settle(client().setPolicy(ADMIN, ALICE, huge));

    const encoded = scValToNative(submittedArgs()[2] as xdr.ScVal) as Record<string, unknown>;
    // Number('92233720368.5477580') * 1e7 loses the trailing digits entirely.
    expect(encoded['max_tx_amount']).toBe(922337203685477580n);
  });

  test('rejects amounts finer than a stroop rather than silently truncating', async () => {
    const tooPrecise = { ...policy(), maxTxAmount: '1.00000001' };

    await expect(client().setPolicy(ADMIN, ALICE, tooPrecise)).rejects.toThrow(/amount/i);
    expect(rpcStub.sendTransaction).not.toHaveBeenCalled();
  });

  test('rejects when no secret key is configured', async () => {
    await expect(
      client({ secretKey: undefined }).setPolicy(ADMIN, ALICE, policy()),
    ).rejects.toThrow(/ENFORCEMENT_SECRET_KEY/);
    expect(rpcStub.sendTransaction).not.toHaveBeenCalled();
  });
});

describe('GuardianContractClient.unfreeze', () => {
  test('passes approvals through as a Vec<Address> and attaches each signed auth entry', async () => {
    const approvers = [APPROVER_1.publicKey(), APPROVER_2.publicKey()];
    const approvals = [
      await signedApproval(APPROVER_1, ALICE, approvers),
      await signedApproval(APPROVER_2, ALICE, approvers),
    ];

    const hash = await settle(client().unfreeze(ALICE, approvals));

    expect(hash).toBe(TX_HASH);
    const args = submittedArgs();
    expect(scValToNative(args[0] as xdr.ScVal)).toBe(ALICE);
    expect(scValToNative(args[1] as xdr.ScVal)).toEqual(approvers);
    // Auth must already be on the operation when it reaches prepareTransaction:
    // assembleTransaction discards simulation's auth only if ours is present.
    const auth = submittedAuth();
    expect(auth).toHaveLength(2);
    expect(
      auth.map((e) => Address.fromScAddress(e.credentials().address().address()).toString()),
    ).toEqual(approvers);
  });

  test('rejects an approval whose signed entry belongs to a different approver', async () => {
    const approvers = [APPROVER_1.publicKey(), APPROVER_2.publicKey()];
    const real = await signedApproval(APPROVER_2, ALICE, approvers);
    const mislabelled: UnfreezeApproval = { approver: APPROVER_1.publicKey(), signedXdr: real.signedXdr };

    await expect(client().unfreeze(ALICE, [mislabelled])).rejects.toThrow(/approver/i);
    expect(rpcStub.sendTransaction).not.toHaveBeenCalled();
  });

  test('rejects an entry signed for a different contract', async () => {
    const approvals = [
      await signedApproval(APPROVER_1, ALICE, [APPROVER_1.publicKey()], OTHER_CONTRACT_ID),
    ];

    await expect(client().unfreeze(ALICE, approvals)).rejects.toThrow(/contract/i);
    expect(rpcStub.sendTransaction).not.toHaveBeenCalled();
  });

  test('rejects an entry signed for a different function', async () => {
    const approvals = [
      await signedApproval(APPROVER_1, ALICE, [APPROVER_1.publicKey()], CONTRACT_ID, 'set_policy'),
    ];

    await expect(client().unfreeze(ALICE, approvals)).rejects.toThrow(/unfreeze/i);
  });

  test('rejects with no approvals rather than submitting an unfreeze that cannot succeed', async () => {
    await expect(client().unfreeze(ALICE, [])).rejects.toThrow(/approval/i);
    expect(rpcStub.sendTransaction).not.toHaveBeenCalled();
  });
});

describe('GuardianContractClient.getFlag', () => {
  test('returns the flag record when one exists', async () => {
    rpcStub.simulateTransaction.mockResolvedValue(
      simulationSuccess(
        nativeToScVal(
          {
            reason: 'velocity anomaly',
            flagged_by: ADMIN,
            ledger: 5000,
            frozen: true,
          },
          {
            type: {
              reason: ['symbol', 'string'],
              flagged_by: ['symbol', 'address'],
              ledger: ['symbol', 'u32'],
              frozen: ['symbol', null],
            },
          },
        ),
      ),
    );

    await expect(client().getFlag(ALICE)).resolves.toEqual({
      reason: 'velocity anomaly',
      flaggedBy: ADMIN,
      ledger: 5000,
      frozen: true,
    });
  });

  test('returns null when the account has never been flagged', async () => {
    rpcStub.simulateTransaction.mockResolvedValue(simulationSuccess(xdr.ScVal.scvVoid()));

    await expect(client().getFlag(ALICE)).resolves.toBeNull();
  });

  test('propagates an RPC failure instead of reporting "no flag"', async () => {
    rpcStub.simulateTransaction.mockRejectedValue(new Error('ECONNREFUSED'));

    await expect(client().getFlag(ALICE)).rejects.toThrow(/ECONNREFUSED/);
  });
});

describe('GuardianContractClient.getTypedPolicy', () => {
  /** An on-chain Policy as the host would return it: stroops, snake_case. */
  function onChainPolicy(maxTxStroops: bigint): xdr.ScVal {
    return nativeToScVal(
      {
        max_tx_amount: maxTxStroops,
        allowlist_mode: true,
        allowed_counterparties: [ALICE],
        approvers: [APPROVER_1.publicKey(), APPROVER_2.publicKey()],
        unfreeze_threshold: 2,
      },
      {
        type: {
          max_tx_amount: ['symbol', 'i128'],
          allowlist_mode: ['symbol', null],
          allowed_counterparties: ['symbol', 'address'],
          approvers: ['symbol', 'address'],
          unfreeze_threshold: ['symbol', 'u32'],
        },
      },
    );
  }

  test('converts stroops to display decimals', async () => {
    // 1000 XLM on-chain is 10_000_000_000 stroops. Handing that straight to
    // the mirror would overstate the ceiling by 1e7 and disable structuring.
    rpcStub.simulateTransaction.mockResolvedValue(
      simulationSuccess(onChainPolicy(10_000_000_000n)),
    );

    await expect(client().getTypedPolicy(ALICE)).resolves.toEqual({
      maxTxAmount: '1000.0000000',
      allowlistMode: true,
      allowedCounterparties: [ALICE],
      approvers: [APPROVER_1.publicKey(), APPROVER_2.publicKey()],
      unfreezeThreshold: 2,
    });
  });

  test('preserves sub-unit precision', async () => {
    rpcStub.simulateTransaction.mockResolvedValue(simulationSuccess(onChainPolicy(1n)));

    const result = await client().getTypedPolicy(ALICE);
    expect(result?.maxTxAmount).toBe('0.0000001');
  });

  test('round-trips whatever setPolicy would have written', async () => {
    // toStroops and fromStroops must be exact inverses, or a policy read back
    // after being set would not equal the policy that was set.
    rpcStub.simulateTransaction.mockResolvedValue(
      simulationSuccess(onChainPolicy(10_000_000_000n)),
    );

    const result = await client().getTypedPolicy(ALICE);
    expect(result?.maxTxAmount).toBe(policy().maxTxAmount);
  });

  test('returns null when the account has no policy on-chain', async () => {
    rpcStub.simulateTransaction.mockResolvedValue({ id: '1', error: POLICY_NOT_FOUND_ERROR });

    await expect(client().getTypedPolicy(ALICE)).resolves.toBeNull();
  });

  test('throws rather than reporting "no policy" when the RPC is unreachable', async () => {
    // Returning null here would let the mirror record an absence it never
    // confirmed — the caller cannot distinguish it from a real un-onboarding.
    rpcStub.simulateTransaction.mockRejectedValue(new Error('ECONNREFUSED'));

    await expect(client().getTypedPolicy(ALICE)).rejects.toThrow(/ECONNREFUSED/);
  });

  test('throws on a contract error that is not PolicyNotFound', async () => {
    rpcStub.simulateTransaction.mockResolvedValue({
      id: '1',
      error: 'HostError: Error(Contract, #3)', // Unauthorized
    });

    await expect(client().getTypedPolicy(ALICE)).rejects.toThrow();
  });
});

describe('GuardianContractClient.getOnboardingState', () => {
  test('onboarded when a policy exists on-chain', async () => {
    rpcStub.simulateTransaction.mockResolvedValue(
      simulationSuccess(nativeToScVal({ unfreeze_threshold: 1 }, { type: { unfreeze_threshold: ['symbol', 'u32'] } })),
    );

    await expect(client().getOnboardingState(ALICE)).resolves.toBe('onboarded');
  });

  test('not_onboarded when the contract returns PolicyNotFound', async () => {
    rpcStub.simulateTransaction.mockResolvedValue({ id: '1', error: POLICY_NOT_FOUND_ERROR });

    await expect(client().getOnboardingState(ALICE)).resolves.toBe('not_onboarded');
  });

  test('unknown when the RPC is unreachable — never mistaken for not_onboarded', async () => {
    rpcStub.simulateTransaction.mockRejectedValue(new Error('ECONNREFUSED'));

    await expect(client().getOnboardingState(ALICE)).resolves.toBe('unknown');
  });

  test('unknown when the contract fails for a reason other than PolicyNotFound', async () => {
    rpcStub.simulateTransaction.mockResolvedValue({
      id: '1',
      error: 'HostError: Error(Contract, #3)', // Unauthorized
    });

    await expect(client().getOnboardingState(ALICE)).resolves.toBe('unknown');
  });

  test('distinguishes the two failures that getPolicy conflates into null', async () => {
    rpcStub.simulateTransaction.mockResolvedValue({ id: '1', error: POLICY_NOT_FOUND_ERROR });
    const missing = await client().getOnboardingState(ALICE);
    const missingPolicy = await client().getPolicy(ALICE);

    rpcStub.simulateTransaction.mockRejectedValue(new Error('ECONNREFUSED'));
    const unreachable = await client().getOnboardingState(ALICE);
    const unreachablePolicy = await client().getPolicy(ALICE);

    expect(missingPolicy).toBeNull();
    expect(unreachablePolicy).toBeNull(); // getPolicy cannot tell these apart
    expect(missing).toBe('not_onboarded');
    expect(unreachable).toBe('unknown');
  });
});
