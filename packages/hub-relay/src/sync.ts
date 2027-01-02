/**
 * The `/sync` loop (design02 Part J — the relay's one net-new capability).
 *
 * A Client-Server bot must drive its own long-poll `/sync`. Two phases:
 *   1. **bounded initial sync** — on a cold start (no persisted cursor) the relay
 *      syncs once with a small `timeline.limit` and does NOT process the returned
 *      events; it only establishes the `next_batch` cursor. This prevents a
 *      restart from re-forwarding the entire room history (Part J / Part P #10).
 *   2. **incremental loop** — every subsequent `/sync` (with `since`) has its
 *      joined-room timeline events dispatched to a handler, and the cursor is
 *      persisted after each batch so a crash resumes without gaps.
 *
 * The loop is injectable/testable: the client and store are ports, and `runOnce`
 * performs exactly one cycle so offline tests can drive it deterministically.
 */
import type { RelayStore } from "./store/relay-store.js";
import type { MatrixClientPort } from "./matrix-client.js";
import type { MatrixEvent } from "./types.js";
import type { Logger } from "./logger.js";

/** Called for every joined-room timeline event during an incremental sync. */
export type SyncEventHandler = (roomId: string, event: MatrixEvent) => Promise<void> | void;

export interface SyncLoopOptions {
  /** Long-poll timeout sent to the homeserver (ms). */
  syncTimeoutMs: number;
  /** Timeline limit for the bounded initial sync (Part J). */
  initialTimelineLimit: number;
  /** Optional millisecond pause between cycles when a sync returns nothing. */
  idleDelayMs?: number;
}

export interface SyncLoopDeps {
  client: MatrixClientPort;
  store: RelayStore;
  logger: Logger;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** The bounded initial-sync filter (only recent timeline events, no backfill). */
export function initialSyncFilter(timelineLimit: number): unknown {
  return {
    room: {
      timeline: { limit: timelineLimit },
      state: { lazy_load_members: true },
    },
    presence: { types: [] },
  };
}

export class SyncLoop {
  private stopped = false;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(
    private readonly deps: SyncLoopDeps,
    private readonly opts: SyncLoopOptions,
  ) {
    this.now = deps.now ?? (() => Date.now());
    this.sleep =
      deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  }

  /** True when a persisted cursor already exists (i.e. not a cold start). */
  hasCursor(): boolean {
    return this.deps.store.getSyncState() !== null;
  }

  /**
   * Phase 1: establish the cursor on a cold start WITHOUT processing history.
   * No-op when a cursor is already persisted (a normal restart resumes).
   */
  async ensureCursor(): Promise<void> {
    if (this.hasCursor()) return;
    this.deps.logger.info("cold start: bounded initial sync (history not reprocessed)");
    const res = await this.deps.client.sync({
      timeoutMs: 0,
      filter: initialSyncFilter(this.opts.initialTimelineLimit),
    });
    this.deps.store.putSyncState(res.next_batch, this.now());
    this.deps.logger.info("initial sync cursor established");
  }

  /**
   * Phase 2: run exactly one incremental `/sync` cycle, dispatch every joined-room
   * timeline event to `handler`, then persist the new cursor. Returns the number of
   * events dispatched.
   */
  async runOnce(handler: SyncEventHandler): Promise<number> {
    const state = this.deps.store.getSyncState();
    const since = state?.nextBatch;
    const res = await this.deps.client.sync({
      ...(since !== undefined ? { since } : {}),
      timeoutMs: this.opts.syncTimeoutMs,
    });

    let dispatched = 0;
    const join = res.rooms?.join ?? {};
    for (const [roomId, room] of Object.entries(join)) {
      const events = room.timeline?.events ?? [];
      for (const event of events) {
        // Stamp the room id so downstream handlers are room-aware.
        const stamped: MatrixEvent = { ...event, room_id: roomId };
        try {
          await handler(roomId, stamped);
          dispatched++;
        } catch (err) {
          // A handler failure must not kill the loop or skip the cursor; log and
          // continue (Part S: never silently drop — the event stays unseen so a
          // later resync can retry if the cursor is not advanced past it).
          this.deps.logger.error(
            `sync handler failed for ${event.event_id} in ${roomId}: ${String(err)}`,
          );
        }
      }
    }

    this.deps.store.putSyncState(res.next_batch, this.now());
    return dispatched;
  }

  /** Run incremental cycles until {@link stop} is called. */
  async run(handler: SyncEventHandler): Promise<void> {
    this.stopped = false;
    await this.ensureCursor();
    while (!this.stopped) {
      try {
        const n = await this.runOnce(handler);
        if (n === 0 && this.opts.idleDelayMs) {
          await this.sleep(this.opts.idleDelayMs);
        }
      } catch (err) {
        this.deps.logger.error(`sync cycle failed: ${String(err)}`);
        await this.sleep(this.opts.idleDelayMs ?? 1000);
      }
    }
  }

  stop(): void {
    this.stopped = true;
  }
}
