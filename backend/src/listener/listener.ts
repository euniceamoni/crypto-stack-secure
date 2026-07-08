import type { AccountsRepo } from '../db/repositories/accounts.js';
import type { TransactionsRepo } from '../db/repositories/transactions.js';
import type { CursorRepo } from '../db/repositories/cursor.js';
import type { ObservedTransaction } from '../types.js';
import { mapPayment, type HorizonPaymentRecord } from './mapPayment.js';

/** Minimal Horizon surface the listener needs; the real client and fakes both satisfy it. */
export interface PaymentsClient {
  fetchPayments(
    account: string,
    cursor: string | null,
    limit: number,
  ): Promise<HorizonPaymentRecord[]>;
}

export interface HorizonListenerDeps {
  accounts: AccountsRepo;
  transactions: TransactionsRepo;
  cursors: CursorRepo;
  client: PaymentsClient;
  /** Invoked once per newly ingested transaction (scoring hook). */
  onTransaction?: (tx: ObservedTransaction) => Promise<void>;
  pageLimit?: number;
}

/**
 * Polls Horizon for payment operations on every monitored account and
 * persists them. Failures on one account never block the others —
 * monitoring degrades per-account rather than failing closed globally.
 */
export class HorizonListener {
  constructor(private readonly deps: HorizonListenerDeps) {}

  /** One poll cycle over all monitored accounts. Returns ingested count. */
  async tick(): Promise<number> {
    const monitored = await this.deps.accounts.listMonitored();
    let ingested = 0;
    for (const account of monitored) {
      try {
        ingested += await this.pollAccount(account.address);
      } catch (err) {
        console.error(
          `listener: polling ${account.address} failed: ${(err as Error).message}`,
        );
      }
    }
    return ingested;
  }

  private async pollAccount(address: string): Promise<number> {
    const cursorKey = `horizon:${address}`;
    const cursor = await this.deps.cursors.get(cursorKey);
    const records = await this.deps.client.fetchPayments(
      address,
      cursor,
      this.deps.pageLimit ?? 200,
    );

    let ingested = 0;
    let lastToken = cursor;
    for (const record of records) {
      const tx = mapPayment(record, address);
      if (tx) {
        const isNew = await this.deps.transactions.insert(tx);
        if (isNew) {
          ingested += 1;
          await this.deps.onTransaction?.(tx);
        }
      }
      lastToken = record.paging_token;
    }
    if (lastToken && lastToken !== cursor) {
      await this.deps.cursors.set(cursorKey, lastToken);
    }
    return ingested;
  }
}
