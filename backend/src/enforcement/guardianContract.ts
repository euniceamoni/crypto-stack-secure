import {
  Account,
  Address,
  BASE_FEE,
  Contract,
  Keypair,
  Operation,
  TransactionBuilder,
  nativeToScVal,
  scValToNative,
  rpc,
  xdr,
} from '@stellar/stellar-sdk';
import type { GuardianPolicy, OnboardingState, UnfreezeApproval } from '../types.js';

export interface GuardianContractConfig {
  rpcUrl: string;
  networkPassphrase: string;
  contractId: string;
  /** Admin (enforcement service) secret key. Required for state changes only. */
  secretKey?: string | undefined;
}

/** Latest flag record as the contract stores it (types.rs FlagRecord). */
export interface GuardianFlagRecord {
  reason: string;
  flaggedBy: string;
  ledger: number;
  frozen: boolean;
}

const POLL_INTERVAL_MS = 1000;
const POLL_ATTEMPTS = 30;

/** Stellar's smallest unit: 1 XLM = 10^7 stroops. */
const STROOP_DECIMALS = 7;
const DECIMAL_AMOUNT = /^(\d+)(?:\.(\d{1,7}))?$/;

/** Guardian's Error::PolicyNotFound (contracts/guardian/src/types.rs). */
const POLICY_NOT_FOUND = 4;

/**
 * Decimal amount string -> i128 stroops, the unit the contract stores.
 *
 * String math throughout: `Number('92233720368.5477580') * 1e7` silently
 * drops digits, and a policy ceiling that is quietly wrong is worse than one
 * that fails loudly. Sub-stroop precision is rejected rather than truncated —
 * truncation would set a threshold the operator never asked for.
 */
function toStroops(amount: string): bigint {
  const match = DECIMAL_AMOUNT.exec(amount.trim());
  if (!match) {
    throw new Error(
      `invalid amount "${amount}": expected a positive decimal with at most ${STROOP_DECIMALS} places`,
    );
  }
  const fraction = (match[2] ?? '').padEnd(STROOP_DECIMALS, '0');
  return BigInt(`${match[1]}${fraction}`);
}

/**
 * Inverse of toStroops: the contract's i128 stroops back to a display decimal.
 *
 * These two must stay exact inverses. If they drift, a policy read back after
 * being written will not equal the policy that was written, and the scoring
 * engine will compare a mis-scaled ceiling against real amounts.
 */
function fromStroops(stroops: bigint): string {
  const unit = 10n ** BigInt(STROOP_DECIMALS);
  const whole = stroops / unit;
  const fraction = stroops % unit;
  return `${whole}.${fraction.toString().padStart(STROOP_DECIMALS, '0')}`;
}

/** The Policy struct as the host returns it: snake_case keys, i128 stroops. */
interface RawPolicy {
  max_tx_amount: bigint;
  allowlist_mode: boolean;
  allowed_counterparties: string[];
  approvers: string[];
  unfreeze_threshold: number;
}

/** The Policy struct, encoded as the map the host expects. */
function policyToScVal(policy: GuardianPolicy): xdr.ScVal {
  return nativeToScVal(
    {
      max_tx_amount: toStroops(policy.maxTxAmount),
      allowlist_mode: policy.allowlistMode,
      allowed_counterparties: policy.allowedCounterparties,
      approvers: policy.approvers,
      unfreeze_threshold: policy.unfreezeThreshold,
    },
    {
      type: {
        max_tx_amount: ['symbol', 'i128'],
        allowlist_mode: ['symbol', null], // booleans encode as scvBool unaided
        allowed_counterparties: ['symbol', 'address'],
        approvers: ['symbol', 'address'],
        unfreeze_threshold: ['symbol', 'u32'],
      },
    },
  );
}

/** The RPC surfaces contract errors as `Error(Contract, #N)` inside a message. */
function isContractError(sim: rpc.Api.SimulateTransactionResponse, code: number): boolean {
  if (!rpc.Api.isSimulationError(sim)) return false;
  return new RegExp(`Error\\(Contract,\\s*#${code}\\)`).test(sim.error);
}

function addressOf(scAddress: xdr.ScAddress): string {
  return Address.fromScAddress(scAddress).toString();
}

/**
 * Typed access to the deployed Guardian contract. Reads use simulation
 * (free, no signature); state changes are signed by the enforcement key.
 */
export class GuardianContractClient {
  private readonly server: rpc.Server;
  private readonly contract: Contract;

  constructor(private readonly config: GuardianContractConfig) {
    this.server = new rpc.Server(config.rpcUrl);
    this.contract = new Contract(config.contractId);
  }

  /** On-chain freeze. Emits account_flagged + account_frozen events. */
  async flagAndFreeze(account: string, reason: string): Promise<string> {
    return this.submit('flag_and_freeze', [
      nativeToScVal(account, { type: 'address' }),
      nativeToScVal(reason, { type: 'string' }),
    ]);
  }

  /** Current on-chain status: 'active' | 'flagged' | 'frozen', or null if no policy. */
  async getStatus(account: string): Promise<'active' | 'flagged' | 'frozen' | null> {
    try {
      const value = await this.read('get_status', [
        nativeToScVal(account, { type: 'address' }),
      ]);
      const statuses = ['active', 'flagged', 'frozen'] as const;
      return statuses[Number(value)] ?? null;
    } catch {
      return null; // PolicyNotFound
    }
  }

  async getPolicy(account: string): Promise<Record<string, unknown> | null> {
    try {
      const value = await this.read('get_policy', [
        nativeToScVal(account, { type: 'address' }),
      ]);
      return value as Record<string, unknown>;
    } catch {
      return null;
    }
  }

  /** Onboard or re-configure an account's policy. Owner or admin only. */
  async setPolicy(caller: string, account: string, policy: GuardianPolicy): Promise<string> {
    return this.submit('set_policy', [
      nativeToScVal(caller, { type: 'address' }),
      nativeToScVal(account, { type: 'address' }),
      policyToScVal(policy),
    ]);
  }

  /**
   * On-chain unfreeze. The contract calls `require_auth()` on every approver,
   * so this transaction only succeeds if each approver has already signed a
   * SorobanAuthorizationEntry for *this exact invocation*; the enforcement key
   * merely assembles them and pays the fee. It cannot mint an approval.
   *
   * Boundary: obtaining those signatures is out of scope for this client. The
   * caller must hand us entries an approver's wallet produced (nonce and
   * expiry included) — see `UnfreezeApproval.signedXdr`. We validate each
   * entry against the invocation we are about to send so a replayed or
   * misdirected signature is rejected here rather than failing on-chain, but
   * signature validity itself is only proven at simulation, which the RPC runs
   * in enforcing mode once auth entries are attached.
   */
  async unfreeze(account: string, approvals: UnfreezeApproval[]): Promise<string> {
    if (approvals.length === 0) {
      throw new Error('unfreeze requires at least one approval; no approval can be synthesized');
    }
    const approvers = approvals.map((approval) => approval.approver);
    const auth = approvals.map((approval) => this.decodeApproval(approval));

    const call = this.contract.call(
      'unfreeze',
      nativeToScVal(account, { type: 'address' }),
      nativeToScVal(approvers, { type: 'address' }),
    );
    const func = call.body().invokeHostFunctionOp().hostFunction();
    // Rebuilt rather than submitted as-is: Contract.call carries no auth, and
    // assembleTransaction only keeps ours if the operation already has some.
    return this.submitOperation(Operation.invokeHostFunction({ func, auth }));
  }

  /** Latest flag record for an account, or null if it was never flagged. */
  async getFlag(account: string): Promise<GuardianFlagRecord | null> {
    // Errors propagate: get_flag returns Option, so a thrown error here means
    // the RPC failed and "no flag" would be a lie.
    const value = await this.read('get_flag', [nativeToScVal(account, { type: 'address' })]);
    if (value === null || value === undefined) return null;

    const record = value as { reason: string; flagged_by: string; ledger: number; frozen: boolean };
    return {
      reason: record.reason,
      flaggedBy: record.flagged_by,
      ledger: record.ledger,
      frozen: record.frozen,
    };
  }

  /**
   * The account's policy in product units, or null when it has none on-chain.
   *
   * This is the symmetric counterpart to setPolicy: that takes display
   * decimals, so this returns them. The untyped getPolicy() above hands back
   * raw snake_case and i128 stroops, and feeding that to the policy mirror
   * would overstate every ceiling by 1e7 — silently, since the scoring engine
   * compares it against Horizon's display amounts and just stops matching.
   *
   * Transport failures throw rather than returning null. A caller mirroring
   * this must not record an absence it never confirmed.
   */
  async getTypedPolicy(account: string): Promise<GuardianPolicy | null> {
    const sim = await this.simulate('get_policy', [
      nativeToScVal(account, { type: 'address' }),
    ]);

    if (!rpc.Api.isSimulationSuccess(sim)) {
      if (isContractError(sim, POLICY_NOT_FOUND)) return null;
      const detail = rpc.Api.isSimulationError(sim) ? sim.error : 'unknown simulation failure';
      throw new Error(`get_policy failed for ${account}: ${detail}`);
    }
    if (!sim.result) throw new Error(`get_policy returned no value for ${account}`);

    const raw = scValToNative(sim.result.retval) as RawPolicy;
    return {
      maxTxAmount: fromStroops(raw.max_tx_amount),
      allowlistMode: raw.allowlist_mode,
      allowedCounterparties: raw.allowed_counterparties,
      approvers: raw.approvers,
      unfreezeThreshold: raw.unfreeze_threshold,
    };
  }

  /**
   * Whether the account has a policy on-chain, and therefore whether Guardian
   * can enforce against it at all.
   *
   * Unlike getStatus/getPolicy above, this never collapses "the RPC is down"
   * into "there is no policy": the caller uses this to decide whether an
   * account is safely monitored, and a transport failure must not be able to
   * mark a covered account unmonitored (nor the reverse).
   */
  async getOnboardingState(account: string): Promise<OnboardingState> {
    let sim: rpc.Api.SimulateTransactionResponse;
    try {
      sim = await this.simulate('get_policy', [nativeToScVal(account, { type: 'address' })]);
    } catch {
      return 'unknown';
    }
    if (rpc.Api.isSimulationSuccess(sim)) return 'onboarded';
    // Any other contract error (Unauthorized, wrong contract id, ...) leaves us
    // unable to answer; only PolicyNotFound proves the account is un-onboarded.
    return isContractError(sim, POLICY_NOT_FOUND) ? 'not_onboarded' : 'unknown';
  }

  /** Decode one approver-signed auth entry and check it is address-scoped. */
  private decodeApproval(approval: UnfreezeApproval): xdr.SorobanAuthorizationEntry {
    let entry: xdr.SorobanAuthorizationEntry;
    try {
      entry = xdr.SorobanAuthorizationEntry.fromXDR(approval.signedXdr, 'base64');
    } catch (cause) {
      throw new Error(`approval from ${approval.approver} is not a valid auth entry`, { cause });
    }

    const credentials = entry.credentials();
    if (credentials.switch() !== xdr.SorobanCredentialsType.sorobanCredentialsAddress()) {
      throw new Error(
        `approval from ${approval.approver} is not address-scoped; each approver must sign their own entry`,
      );
    }
    const signer = addressOf(credentials.address().address());
    if (signer !== approval.approver) {
      throw new Error(`approval claims approver ${approval.approver} but is signed by ${signer}`);
    }
    this.assertAuthorizesUnfreeze(entry, approval.approver);
    return entry;
  }

  /** Reject a signature harvested for some other call before we pay for it. */
  private assertAuthorizesUnfreeze(entry: xdr.SorobanAuthorizationEntry, approver: string): void {
    const invocation = entry.rootInvocation().function();
    const contractFn = xdr.SorobanAuthorizedFunctionType.sorobanAuthorizedFunctionTypeContractFn();
    if (invocation.switch() !== contractFn) {
      throw new Error(`approval from ${approver} does not authorize a contract call`);
    }

    const call = invocation.contractFn();
    const target = addressOf(call.contractAddress());
    if (target !== this.config.contractId) {
      throw new Error(
        `approval from ${approver} authorizes contract ${target}, not ${this.config.contractId}`,
      );
    }
    const fn = call.functionName().toString();
    if (fn !== 'unfreeze') {
      throw new Error(`approval from ${approver} authorizes ${fn}, not unfreeze`);
    }
  }

  private signer(): Keypair {
    if (!this.config.secretKey) {
      throw new Error('ENFORCEMENT_SECRET_KEY is not configured; cannot enforce on-chain');
    }
    return Keypair.fromSecret(this.config.secretKey);
  }

  /** Raw simulation, so callers that must inspect the failure can. */
  private async simulate(
    method: string,
    args: xdr.ScVal[],
  ): Promise<rpc.Api.SimulateTransactionResponse> {
    // Simulation is read-only: any source account works, funded or not.
    const sourceKey = this.config.secretKey
      ? Keypair.fromSecret(this.config.secretKey)
      : Keypair.random();
    const account = new Account(sourceKey.publicKey(), '0');

    const tx = new TransactionBuilder(account, {
      fee: BASE_FEE,
      networkPassphrase: this.config.networkPassphrase,
    })
      .addOperation(this.contract.call(method, ...args))
      .setTimeout(60)
      .build();

    return this.server.simulateTransaction(tx);
  }

  private async read(method: string, args: xdr.ScVal[]): Promise<unknown> {
    const sim = await this.simulate(method, args);
    if (!rpc.Api.isSimulationSuccess(sim)) {
      throw new Error(`simulation of ${method} failed: ${JSON.stringify(sim)}`);
    }
    return sim.result ? scValToNative(sim.result.retval) : null;
  }

  private async submit(method: string, args: xdr.ScVal[]): Promise<string> {
    return this.submitOperation(this.contract.call(method, ...args));
  }

  private async submitOperation(operation: xdr.Operation): Promise<string> {
    const keypair = this.signer();
    const source = await this.server.getAccount(keypair.publicKey());

    const tx = new TransactionBuilder(source, {
      fee: BASE_FEE,
      networkPassphrase: this.config.networkPassphrase,
    })
      .addOperation(operation)
      .setTimeout(60)
      .build();

    const prepared = await this.server.prepareTransaction(tx);
    prepared.sign(keypair);

    const sent = await this.server.sendTransaction(prepared);
    if (sent.status === 'ERROR') {
      throw new Error(`sendTransaction failed: ${JSON.stringify(sent.errorResult)}`);
    }

    for (let i = 0; i < POLL_ATTEMPTS; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
      const status = await this.server.getTransaction(sent.hash);
      if (status.status === rpc.Api.GetTransactionStatus.SUCCESS) {
        return sent.hash;
      }
      if (status.status === rpc.Api.GetTransactionStatus.FAILED) {
        throw new Error(`transaction ${sent.hash} failed on-chain`);
      }
    }
    throw new Error(`transaction ${sent.hash} not confirmed after ${POLL_ATTEMPTS}s`);
  }
}
