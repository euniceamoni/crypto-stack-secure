import { rpc, scValToNative } from '@stellar/stellar-sdk';
import type {
  GuardianEvent,
  GuardianEventType,
  GuardianEventsClient,
} from './guardianEvents.js';

const KNOWN_TYPES: ReadonlySet<string> = new Set([
  'policy_set',
  'account_flagged',
  'account_frozen',
  'account_unfrozen',
]);

/** How far back to start when no cursor exists yet (~1 day of ledgers). */
const INITIAL_LOOKBACK_LEDGERS = 17_280;

/** Fetches and decodes Guardian contract events from Soroban RPC. */
export class GuardianRpcClient implements GuardianEventsClient {
  private readonly server: rpc.Server;

  constructor(
    rpcUrl: string,
    private readonly contractId: string,
  ) {
    this.server = new rpc.Server(rpcUrl);
  }

  async fetchEvents(
    cursor: string | null,
  ): Promise<{ events: GuardianEvent[]; cursor: string | null }> {
    const filters: rpc.Server.GetEventsRequest['filters'] = [
      { type: 'contract', contractIds: [this.contractId] },
    ];
    let request: rpc.Server.GetEventsRequest;
    if (cursor) {
      request = { filters, cursor, limit: 100 };
    } else {
      const latest = await this.server.getLatestLedger();
      request = {
        filters,
        startLedger: Math.max(1, latest.sequence - INITIAL_LOOKBACK_LEDGERS),
        limit: 100,
      };
    }

    const response = await this.server.getEvents(request);
    const events: GuardianEvent[] = [];
    for (const event of response.events) {
      const decoded = this.decode(event);
      if (decoded) events.push(decoded);
    }
    return { events, cursor: response.cursor ?? null };
  }

  private decode(event: rpc.Api.EventResponse): GuardianEvent | null {
    try {
      const [nameVal, accountVal] = event.topic;
      if (!nameVal || !accountVal) return null;
      const name = scValToNative(nameVal) as string;
      if (!KNOWN_TYPES.has(name)) return null;
      return {
        id: event.id,
        type: name as GuardianEventType,
        account: String(scValToNative(accountVal)),
        data: scValToNative(event.value),
        ledger: event.ledger,
      };
    } catch (err) {
      console.error(`guardian-events: failed to decode event ${event.id}:`, err);
      return null;
    }
  }
}
