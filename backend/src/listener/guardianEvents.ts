import type { AuditRepo } from '../db/repositories/audit.js';
import type { CursorRepo } from '../db/repositories/cursor.js';
import type { PolicyStateRepo } from '../db/repositories/policyState.js';

export type GuardianEventType =
  | 'policy_set'
  | 'account_flagged'
  | 'account_frozen'
  | 'account_unfrozen';

/** A Guardian contract event, already decoded from XDR. */
export interface GuardianEvent {
  id: string;
  type: GuardianEventType;
  account: string;
  data: unknown;
  ledger: number;
}

export interface GuardianEventsClient {
  fetchEvents(
    cursor: string | null,
  ): Promise<{ events: GuardianEvent[]; cursor: string | null }>;
}

export interface GuardianEventsListenerDeps {
  policyState: PolicyStateRepo;
  audit: AuditRepo;
  cursors: CursorRepo;
  client: GuardianEventsClient;
}

const CURSOR_KEY = 'guardian-events';

/**
 * Mirrors Guardian contract events into the local database: on-chain
 * status transitions update policy_state, and every event lands in the
 * audit log. The chain remains authoritative; this is the queryable copy.
 */
export class GuardianEventsListener {
  constructor(private readonly deps: GuardianEventsListenerDeps) {}

  async tick(): Promise<number> {
    const stored = await this.deps.cursors.get(CURSOR_KEY);
    const { events, cursor: pageCursor } = await this.deps.client.fetchEvents(stored);

    // Some clients (and retries) can return already-seen events; skip
    // everything up to and including the stored cursor id.
    let fresh = events;
    if (stored) {
      const idx = events.findIndex((e) => e.id === stored);
      if (idx >= 0) fresh = events.slice(idx + 1);
    }

    for (const event of fresh) {
      await this.apply(event);
    }

    // RPC getEvents scans a bounded ledger chunk per call and returns a
    // paging cursor even when the chunk held no events — persist it or
    // the listener rescans the same empty chunk forever.
    const next = pageCursor ?? fresh.at(-1)?.id ?? null;
    if (next && next !== stored) await this.deps.cursors.set(CURSOR_KEY, next);
    return fresh.length;
  }

  private async apply(event: GuardianEvent): Promise<void> {
    switch (event.type) {
      case 'policy_set':
        await this.deps.policyState.markSynced(event.account);
        break;
      case 'account_flagged':
        await this.deps.policyState.setStatus(event.account, 'flagged');
        break;
      case 'account_frozen':
        await this.deps.policyState.setStatus(event.account, 'frozen');
        break;
      case 'account_unfrozen':
        await this.deps.policyState.setStatus(event.account, 'active');
        break;
    }
    await this.deps.audit.record('guardian-contract', event.type, event.account, {
      eventId: event.id,
      ledger: event.ledger,
      data: event.data,
    });
  }
}
