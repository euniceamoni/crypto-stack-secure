import type { AuditRepo } from '../db/repositories/audit.js';
import type { CursorRepo } from '../db/repositories/cursor.js';
import type { PolicyStateRepo } from '../db/repositories/policyState.js';
import type { GuardianPolicy } from '../types.js';

/**
 * Reads an account's policy from the chain.
 *
 * Amounts must already be display decimals (see GuardianPolicy) — the contract
 * stores stroops, and converting is the adapter's job, not the mirror's. A
 * stroops value written straight into policy_state would overstate every
 * ceiling by 1e7 and silently disable structuring detection.
 */
export interface PolicySource {
  getPolicy(account: string): Promise<GuardianPolicy | null>;
}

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
  /**
   * Required, not optional, on purpose: an unwired policy source is exactly the
   * bug this dependency exists to fix, and a required field turns that mistake
   * into a compile error instead of a rule that silently never fires.
   */
  policySource: PolicySource;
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
        await this.syncPolicy(event.account);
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

  /**
   * Fetch the policy the chain just told us was set, and mirror it.
   *
   * This previously called markSynced(), which wrote only synced_at and left
   * every policy column NULL. Nothing else populated them, so max_tx_amount was
   * NULL in production forever — and the structuring rule returns early on a
   * null ceiling, meaning one of the five advertised heuristics could never
   * fire. The mirror simultaneously claimed, via synced_at, to be current.
   *
   * A failed read is therefore NOT marked synced: asserting freshness for data
   * we never fetched is what made the original bug invisible. We leave the
   * mirror absent/stale, record why, and let the next policy_set retry. That
   * keeps detection failing open — degraded, never silently wrong.
   */
  private async syncPolicy(account: string): Promise<void> {
    let policy: GuardianPolicy | null;
    try {
      policy = await this.deps.policySource.getPolicy(account);
    } catch (err) {
      await this.recordSyncFailure(account, (err as Error).message);
      return;
    }

    if (!policy) {
      // The event says a policy was set but the chain read found none — an RPC
      // lagging behind the event stream, or a node disagreeing. Either way we
      // cannot mirror what we cannot read.
      await this.recordSyncFailure(account, 'policy_set event but no policy on-chain');
      return;
    }

    await this.deps.policyState.upsertPolicy(account, policy);
  }

  private async recordSyncFailure(account: string, reason: string): Promise<void> {
    await this.deps.audit.record('guardian-contract', 'policy_sync_failed', account, {
      reason,
    });
  }
}
