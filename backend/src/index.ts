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
  });

  const review = new ReviewService({ flags, audit, contract });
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
    },
    { corsOrigin: config.DASHBOARD_ORIGIN },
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
