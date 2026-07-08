import {
  Account,
  BASE_FEE,
  Contract,
  Keypair,
  TransactionBuilder,
  nativeToScVal,
  scValToNative,
  rpc,
  type xdr,
} from '@stellar/stellar-sdk';

export interface GuardianContractConfig {
  rpcUrl: string;
  networkPassphrase: string;
  contractId: string;
  /** Admin (enforcement service) secret key. Required for state changes only. */
  secretKey?: string | undefined;
}

const POLL_INTERVAL_MS = 1000;
const POLL_ATTEMPTS = 30;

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

  private signer(): Keypair {
    if (!this.config.secretKey) {
      throw new Error('ENFORCEMENT_SECRET_KEY is not configured; cannot enforce on-chain');
    }
    return Keypair.fromSecret(this.config.secretKey);
  }

  private async read(method: string, args: xdr.ScVal[]): Promise<unknown> {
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

    const sim = await this.server.simulateTransaction(tx);
    if (!rpc.Api.isSimulationSuccess(sim)) {
      throw new Error(`simulation of ${method} failed: ${JSON.stringify(sim)}`);
    }
    return sim.result ? scValToNative(sim.result.retval) : null;
  }

  private async submit(method: string, args: xdr.ScVal[]): Promise<string> {
    const keypair = this.signer();
    const source = await this.server.getAccount(keypair.publicKey());

    const tx = new TransactionBuilder(source, {
      fee: BASE_FEE,
      networkPassphrase: this.config.networkPassphrase,
    })
      .addOperation(this.contract.call(method, ...args))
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
