import {
  Asset,
  BASE_FEE,
  Horizon,
  Keypair,
  Operation,
  StrKey,
  TransactionBuilder,
  type Transaction,
  type TransactionSource,
} from '@stellar/stellar-sdk';
import type {
  AssetEnforcementResult,
  EnforcementScope,
  FreezeOutcome,
  ProtectedAsset,
} from '../types.js';

/**
 * Native XLM. It has no issuer, so no trustline exists to revoke and no account
 * can authorize away someone's lumens. Freezing XLM is impossible by protocol
 * design — this constant exists so that fact is stated once, explicitly, rather
 * than emerging from a failed lookup somewhere.
 */
export const NATIVE_ASSET: ProtectedAsset = {
  code: 'XLM',
  issuer: 'native',
  scope: 'advisory',
};

/** Issuer addresses that denote the native asset rather than a real account. */
const NATIVE_ISSUER_MARKERS = new Set(['', 'native', 'XLM']);

/** Supplies issuer signing keys from config. Never reads the environment itself. */
export interface IssuerKeyProvider {
  /** The issuer's secret key, or undefined when Guardian cannot sign for it. */
  keyFor(issuer: string): string | undefined;
}

export interface IssuerAccountFlags {
  authRevocable: boolean;
}

/**
 * The chain access an enforcer needs. Injected rather than constructed so tests
 * can drive every branch without a live network.
 */
export interface StellarNetwork {
  accountFlags(accountId: string): Promise<IssuerAccountFlags>;
  /** The issuer as a transaction source: supplies the sequence number to sign against. */
  loadAccount(accountId: string): Promise<TransactionSource>;
  /** Submits a signed transaction and resolves to its hash. */
  submit(tx: Transaction): Promise<string>;
}

export interface AssetEnforcerDeps {
  network: StellarNetwork;
  keys: IssuerKeyProvider;
  networkPassphrase: string;
}

/**
 * A scope decision plus why it was reached. `error` is set only when the scope
 * is advisory because verification *failed* — as opposed to the asset being
 * genuinely unenforceable. Collapsing those two cases would hide a Horizon
 * outage behind a word that also legitimately means "nothing is wrong".
 */
interface ScopeDecision {
  scope: EnforcementScope;
  error: string | null;
}

const TX_TIMEOUT_SECONDS = 60;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isNativeAsset(asset: ProtectedAsset): boolean {
  return NATIVE_ISSUER_MARKERS.has(asset.issuer);
}

/**
 * Turns a Guardian freeze into an actual halt on asset movement — and reports
 * honestly when it cannot.
 *
 * Guardian can only truly stop an asset when it can sign as that asset's issuer
 * AND the issuer has AUTH_REVOCABLE set, because only then can it clear the
 * AUTHORIZED flag on the holder's trustline. Every other case is advisory: the
 * freeze is recorded, but the money can still move. That distinction is derived
 * from the chain on every call and is never inferred from config.
 */
export class AssetEnforcer {
  constructor(private readonly deps: AssetEnforcerDeps) {}

  /**
   * Whether Guardian can actually halt this asset. `ProtectedAsset.scope` is a
   * config-time claim and is deliberately ignored here — a claim of 'binding'
   * that the chain does not support is exactly the failure this guards against.
   */
  async resolveScope(asset: ProtectedAsset): Promise<EnforcementScope> {
    const decision = await this.decideScope(asset);
    return decision.scope;
  }

  private async decideScope(asset: ProtectedAsset): Promise<ScopeDecision> {
    // Native XLM has no issuer and no trustline: unenforceable by protocol.
    if (isNativeAsset(asset)) return { scope: 'advisory', error: null };

    // A malformed issuer is not an account we could ever sign for.
    if (!StrKey.isValidEd25519PublicKey(asset.issuer)) {
      return { scope: 'advisory', error: null };
    }

    // No key means no authority to revoke, so skip the network call entirely.
    if (!this.deps.keys.keyFor(asset.issuer)) return { scope: 'advisory', error: null };

    try {
      const flags = await this.deps.network.accountFlags(asset.issuer);
      // Without AUTH_REVOCABLE the issuer cannot claw back authorization it has
      // already granted, so holding its key buys us nothing.
      return { scope: flags.authRevocable ? 'binding' : 'advisory', error: null };
    } catch (error: unknown) {
      // Unverified is not binding. We fail closed on the *claim*, not on the
      // freeze: the freeze still stands, we just refuse to overstate its reach.
      return { scope: 'advisory', error: errorMessage(error) };
    }
  }

  /**
   * Clears the AUTHORIZED flag on `account`'s trustline to `asset`.
   *
   * Advisory assets submit nothing and return a null hash: there is no
   * transaction to point at because no transaction happened. Errors are
   * returned, not thrown, so one asset cannot abort a multi-asset freeze.
   */
  async revokeTrustline(account: string, asset: ProtectedAsset): Promise<AssetEnforcementResult> {
    const decision = await this.decideScope(asset);
    if (decision.scope === 'advisory') {
      return { asset, scope: 'advisory', txHash: null, error: decision.error };
    }

    try {
      const txHash = await this.submitRevocation(account, asset);
      return { asset, scope: 'binding', txHash, error: null };
    } catch (error: unknown) {
      // The asset was binding in principle but we failed to bind it in fact.
      // Reporting scope 'binding' with a null hash keeps both truths visible.
      return { asset, scope: 'binding', txHash: null, error: errorMessage(error) };
    }
  }

  /** Builds, signs, and submits the SetTrustLineFlags revocation. */
  private async submitRevocation(account: string, asset: ProtectedAsset): Promise<string> {
    const secret = this.deps.keys.keyFor(asset.issuer);
    if (!secret) {
      // decideScope only returns 'binding' when a key exists; reaching here
      // means the provider changed under us.
      throw new Error(`no issuer key for ${asset.issuer}`);
    }

    const keypair = Keypair.fromSecret(secret);
    const source = await this.deps.network.loadAccount(keypair.publicKey());

    const tx = new TransactionBuilder(source, {
      fee: BASE_FEE,
      networkPassphrase: this.deps.networkPassphrase,
    })
      .addOperation(
        Operation.setTrustLineFlags({
          trustor: account,
          asset: new Asset(asset.code, asset.issuer),
          // Clearing AUTHORIZED is what actually halts transfers. Everything
          // else in this class exists to establish the right to do this.
          flags: { authorized: false },
        }),
      )
      .setTimeout(TX_TIMEOUT_SECONDS)
      .build();

    tx.sign(keypair);
    return this.deps.network.submit(tx);
  }

  /**
   * Attempts every asset and aggregates the results.
   *
   * `fullyBinding` is the safety-critical output: it is true only when every
   * asset was genuinely halted on-chain. Any advisory asset, any error, and an
   * empty asset list all make it false — an operator must be able to read it
   * without interpreting it.
   */
  async enforceFreeze(
    account: string,
    assets: ProtectedAsset[],
    contractTxHash: string,
  ): Promise<FreezeOutcome> {
    const assetResults: AssetEnforcementResult[] = [];
    // Sequential on purpose: revocations share the issuer's sequence number, so
    // concurrent submissions for one issuer would collide.
    for (const asset of assets) {
      assetResults.push(await this.revokeTrustline(account, asset));
    }

    // `[].every()` is vacuously true, so an empty list must be excluded first:
    // freezing nothing is not a fully binding freeze.
    const fullyBinding =
      assetResults.length > 0 &&
      assetResults.every((r) => r.scope === 'binding' && r.txHash !== null && r.error === null);

    return { contractTxHash, assetResults, fullyBinding };
  }
}

/** Live Horizon implementation of {@link StellarNetwork}. */
export class HorizonNetwork implements StellarNetwork {
  private readonly server: Horizon.Server;

  constructor(horizonUrl: string) {
    this.server = new Horizon.Server(horizonUrl);
  }

  async accountFlags(accountId: string): Promise<IssuerAccountFlags> {
    const account = await this.server.loadAccount(accountId);
    return { authRevocable: account.flags.auth_revocable };
  }

  async loadAccount(accountId: string): Promise<TransactionSource> {
    return this.server.loadAccount(accountId);
  }

  async submit(tx: Transaction): Promise<string> {
    const response = await this.server.submitTransaction(tx);
    if (!response.successful) {
      throw new Error(`trustline revocation ${response.hash} failed on-chain`);
    }
    return response.hash;
  }
}
