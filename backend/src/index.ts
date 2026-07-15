import { Keypair } from '@stellar/stellar-sdk';
import { loadConfig, assertNotMainnet } from './config.js';
import { getPool, closePool } from './db/pool.js';
import { migrate } from './db/migrate.js';
import { AccountsRepo } from './db/repositories/accounts.js';
import { TransactionsRepo } from './db/repositories/transactions.js';
import { FlagsRepo } from './db/repositories/flags.js';
import { AuditRepo } from './db/repositories/audit.js';
import { DenylistRepo } from './db/repositories/denylist.js';
import { CursorRepo } from './db/repositories/cursor.js';
import { PolicyStateRepo } from './db/repositories/policyState.js';
import { ReviewersRepo } from './db/repositories/reviewers.js';
import { AssetsRepo } from './db/repositories/assets.js';
import {
  AssetEnforcer,
  HorizonNetwork,
  type IssuerKeyProvider,
} from './enforcement/assetEnforcer.js';
import { Sep10Service, InMemoryNonceStore } from './auth/sep10.js';
import { HmacSessionTokens } from './auth/token.js';
import { HorizonListener } from './listener/listener.js';
import { HorizonClient } from './listener/horizonClient.js';
import { GuardianEventsListener } from './listener/guardianEvents.js';
import { GuardianRpcClient } from './listener/guardianRpcClient.js';
import { ContextBuilder } from './scoring/contextBuilder.js';
import { RiskEngine, DEFAULT_RULES } from './scoring/engine.js';
import { TransactionPipeline } from './enforcement/pipeline.js';
import { WebhookNotifier } from './enforcement/notifier.js';
import { ReviewService } from './enforcement/reviewService.js';
import { ContractAutoEnforcer } from './enforcement/autoEnforcer.js';
import { GuardianContractClient } from './enforcement/guardianContract.js';
import { buildServer } from './api/server.js';

/**
 * Maps issuer address -> issuing secret, for the assets Guardian can genuinely
 * halt. Absence is not an error: an issuer we hold no key for is advisory, and
 * saying so is the whole point of the scope distinction.
 */
function buildIssuerKeys(secrets: string | undefined): IssuerKeyProvider {
  const byIssuer = new Map<string, string>();
  for (const secret of secrets?.split(',') ?? []) {
    const trimmed = secret.trim();
    if (!trimmed) continue;
    // Fails fast on a malformed key rather than silently downgrading the asset
    // to advisory later, which would look identical to "not configured".
    byIssuer.set(Keypair.fromSecret(trimmed).publicKey(), trimmed);
  }
  return { keyFor: (issuer) => byIssuer.get(issuer) };
}

async function main(): Promise<void> {
  const config = loadConfig();
  assertNotMainnet(config);
  await migrate(config.DATABASE_URL);

  const pool = getPool(config.DATABASE_URL);
  const accounts = new AccountsRepo(pool);
  const transactions = new TransactionsRepo(pool);
  const flags = new FlagsRepo(pool);
  const audit = new AuditRepo(pool);
  const denylist = new DenylistRepo(pool);
  const cursors = new CursorRepo(pool);
  const policyState = new PolicyStateRepo(pool);
  const reviewers = new ReviewersRepo(pool);
  const assets = new AssetsRepo(pool);

  const contract = new GuardianContractClient({
    rpcUrl: config.SOROBAN_RPC_URL,
    networkPassphrase: config.NETWORK_PASSPHRASE,
    contractId: config.GUARDIAN_CONTRACT_ID,
    secretKey: config.ENFORCEMENT_SECRET_KEY,
  });

  const pipeline = new TransactionPipeline({
    contextBuilder: new ContextBuilder({ transactions, denylist, policyState }),
    engine: new RiskEngine(DEFAULT_RULES),
    flags,
    accounts,
    audit,
    enforcement: new ContractAutoEnforcer(contract, audit),
    notifier: new WebhookNotifier(config.ALERT_WEBHOOK_URL),
  });

  const horizonListener = new HorizonListener({
    accounts,
    transactions,
    cursors,
    client: new HorizonClient(config.HORIZON_URL),
    onTransaction: (tx) => pipeline.process(tx),
  });

  const eventsListener = new GuardianEventsListener({
    policyState,
    audit,
    cursors,
    client: new GuardianRpcClient(config.SOROBAN_RPC_URL, config.GUARDIAN_CONTRACT_ID),
    // Adapted rather than passed directly: the client also exposes an untyped
    // getPolicy() returning raw stroops, and the mirror must only ever receive
    // the display-decimal form. Naming the conversion here keeps the wrong
    // method from being wired in by autocomplete.
    policySource: { getPolicy: (account) => contract.getTypedPolicy(account) },
  });

  const review = new ReviewService({ flags, audit, contract });

  const assetEnforcer = new AssetEnforcer({
    network: new HorizonNetwork(config.HORIZON_URL),
    keys: buildIssuerKeys(config.ISSUER_SECRET_KEYS),
    networkPassphrase: config.NETWORK_PASSPHRASE,
  });

  const sep10 = new Sep10Service({
    serverKeypair: Keypair.fromSecret(config.SEP10_SERVER_SECRET),
    networkPassphrase: config.NETWORK_PASSPHRASE,
    homeDomain: config.SEP10_HOME_DOMAIN,
    webAuthDomain: config.SEP10_WEB_AUTH_DOMAIN ?? config.SEP10_HOME_DOMAIN,
    // In-memory: replay protection does not survive a restart and does not
    // span replicas. Single-process only until this is DB-backed.
    nonceStore: new InMemoryNonceStore(),
  });

  const app = buildServer(
    {
      accounts,
      transactions,
      flags,
      audit,
      denylist,
      policyState,
      review,
      contract,
      reviewers,
      assets,
      assetEnforcer,
      sep10,
      tokens: new HmacSessionTokens(config.SESSION_SIGNING_SECRET),
    },
    {
      corsOrigin: config.DASHBOARD_ORIGIN,
      // set_policy calls caller.require_auth(), and the enforcement key is the
      // only signature this service can produce — so it is the only caller it
      // can present. Undefined when no key is configured, which makes the
      // policy endpoint report 503 rather than fail obscurely at submit time.
      enforcementAddress: config.ENFORCEMENT_SECRET_KEY
        ? Keypair.fromSecret(config.ENFORCEMENT_SECRET_KEY).publicKey()
        : undefined,
    },
  );

  const server = app.listen(config.PORT, () => {
    process.stdout.write(`guardian backend listening on :${config.PORT}\n`);
  });

  let stopping = false;
  const pollLoop = async (): Promise<void> => {
    while (!stopping) {
      try {
        await horizonListener.tick();
        await eventsListener.tick();
      } catch (err) {
        console.error('poll loop error:', err);
      }
      await new Promise((resolve) => setTimeout(resolve, config.POLL_INTERVAL_MS));
    }
  };
  const loop = pollLoop();

  const shutdown = async (): Promise<void> => {
    stopping = true;
    server.close();
    await loop;
    await closePool();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error('fatal:', err);
  process.exit(1);
});
