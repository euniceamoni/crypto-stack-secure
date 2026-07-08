import type { HorizonPaymentRecord } from './mapPayment.js';
import type { PaymentsClient } from './listener.js';

/**
 * Thin Horizon REST client for payment operations.
 * Uses join=transactions so memo and ledger arrive in one request.
 */
export class HorizonClient implements PaymentsClient {
  constructor(private readonly baseUrl: string) {}

  async fetchPayments(
    account: string,
    cursor: string | null,
    limit: number,
  ): Promise<HorizonPaymentRecord[]> {
    const url = new URL(`/accounts/${account}/payments`, this.baseUrl);
    url.searchParams.set('order', 'asc');
    url.searchParams.set('limit', String(limit));
    url.searchParams.set('join', 'transactions');
    if (cursor) url.searchParams.set('cursor', cursor);

    const res = await fetch(url, { headers: { Accept: 'application/json' } });
    if (res.status === 404) return []; // account not yet funded on-chain
    if (!res.ok) {
      throw new Error(`Horizon ${res.status} for ${url.pathname}`);
    }
    const body = (await res.json()) as {
      _embedded?: { records?: HorizonPaymentRecord[] };
    };
    return body._embedded?.records ?? [];
  }
}
