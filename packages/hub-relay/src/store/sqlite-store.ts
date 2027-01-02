/**
 * SqliteRelayStore: the durable, production {@link RelayStore} (design02 Part I).
 *
 * One SQLite file for the relay, WAL journalled, mirroring core's
 * `SqliteMappingStore`. Upserts are single atomic statements (INSERT ... ON
 * CONFLICT / INSERT OR REPLACE) so they are idempotent and restart-safe.
 *
 * Uses better-sqlite3 v13 (requires Node >=22; CI runs Node 22). v13 bundles
 * prebuilt N-API binaries — no install-time download, no node-gyp compile, and no
 * pnpm `onlyBuiltDependencies` entry (an allowlist entry triggers a spurious build).
 */
import Database from "better-sqlite3";
import type { Platform } from "@matrix-china-im/core";
import type { OutboundState } from "../types.js";
import type {
  DeadLetterRow,
  HubMapRow,
  HubPortalRow,
  HubStateRow,
  OutboundPatch,
  OutboundRow,
  RelayStore,
  SyncStateRow,
} from "./relay-store.js";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sync_state (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  next_batch TEXT NOT NULL,
  since_ts   INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS seen_events (
  event_id TEXT PRIMARY KEY,
  seen_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_seen_events_at ON seen_events(seen_at);
CREATE TABLE IF NOT EXISTS hub_map (
  portal_event_id        TEXT PRIMARY KEY,
  hub_event_id           TEXT NOT NULL,
  portal_room_id         TEXT NOT NULL,
  hub_room_id            TEXT NOT NULL,
  platform               TEXT NOT NULL,
  remote_conversation_id TEXT,
  created_at             INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_hub_map_hub ON hub_map(hub_event_id);
CREATE TABLE IF NOT EXISTS outbound_map (
  hub_event_id               TEXT PRIMARY KEY,
  portal_room_id             TEXT NOT NULL,
  platform                   TEXT NOT NULL,
  original_hub_sender        TEXT NOT NULL,
  original_hub_event_id      TEXT NOT NULL,
  correlation_id             TEXT NOT NULL,
  outbound_remote_message_id TEXT,
  portal_event_id            TEXT,
  state                      TEXT NOT NULL,
  attempts                   INTEGER NOT NULL DEFAULT 0,
  next_attempt_at            INTEGER NOT NULL,
  created_at                 INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_outbound_corr ON outbound_map(correlation_id);
CREATE INDEX IF NOT EXISTS idx_outbound_portal_event ON outbound_map(portal_event_id);
CREATE INDEX IF NOT EXISTS idx_outbound_due ON outbound_map(next_attempt_at);
CREATE TABLE IF NOT EXISTS hub_portals (
  portal_room_id         TEXT PRIMARY KEY,
  hub_room_id            TEXT NOT NULL,
  platform               TEXT NOT NULL,
  remote_conversation_id TEXT
);
CREATE INDEX IF NOT EXISTS idx_hub_portals_hub ON hub_portals(hub_room_id);
CREATE TABLE IF NOT EXISTS hub_state (
  hub_room_id  TEXT PRIMARY KEY,
  created_by   TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  bot_token_id TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS dead_letter (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  payload   TEXT NOT NULL,
  reason    TEXT NOT NULL,
  failed_at INTEGER NOT NULL
);
`;

interface HubMapDbRow {
  portal_event_id: string; hub_event_id: string; portal_room_id: string;
  hub_room_id: string; platform: string; remote_conversation_id: string | null;
  created_at: number;
}
interface OutboundDbRow {
  hub_event_id: string; portal_room_id: string; platform: string;
  original_hub_sender: string; original_hub_event_id: string; correlation_id: string;
  outbound_remote_message_id: string | null; portal_event_id: string | null;
  state: string; attempts: number; next_attempt_at: number; created_at: number;
}
interface HubPortalDbRow {
  portal_room_id: string; hub_room_id: string; platform: string;
  remote_conversation_id: string | null;
}

const OUTBOUND_COLS =
  "hub_event_id, portal_room_id, platform, original_hub_sender, original_hub_event_id, correlation_id, outbound_remote_message_id, portal_event_id, state, attempts, next_attempt_at, created_at";

function toHubMap(r: HubMapDbRow): HubMapRow {
  return {
    portalEventId: r.portal_event_id,
    hubEventId: r.hub_event_id,
    portalRoomId: r.portal_room_id,
    hubRoomId: r.hub_room_id,
    platform: r.platform as Platform,
    remoteConversationId: r.remote_conversation_id,
    createdAt: r.created_at,
  };
}
function toOutbound(r: OutboundDbRow): OutboundRow {
  return {
    hubEventId: r.hub_event_id,
    portalRoomId: r.portal_room_id,
    platform: r.platform as Platform,
    originalHubSender: r.original_hub_sender,
    originalHubEventId: r.original_hub_event_id,
    correlationId: r.correlation_id,
    outboundRemoteMessageId: r.outbound_remote_message_id,
    portalEventId: r.portal_event_id,
    state: r.state as OutboundState,
    attempts: r.attempts,
    nextAttemptAt: r.next_attempt_at,
    createdAt: r.created_at,
  };
}
function toHubPortal(r: HubPortalDbRow): HubPortalRow {
  return {
    hubRoomId: r.hub_room_id,
    portalRoomId: r.portal_room_id,
    platform: r.platform as Platform,
    remoteConversationId: r.remote_conversation_id,
  };
}

export interface SqliteRelayStoreOptions {
  /** Open read-only. */
  readonly?: boolean;
}

export class SqliteRelayStore implements RelayStore {
  private readonly db: Database.Database;

  constructor(path: string, opts: SqliteRelayStoreOptions = {}) {
    this.db = new Database(path, { readonly: opts.readonly === true });
    if (path !== ":memory:") this.db.pragma("journal_mode = WAL");
    this.db.pragma("synchronous = NORMAL");
    this.db.exec(SCHEMA);
  }

  getSyncState(): SyncStateRow | null {
    const r = this.db
      .prepare("SELECT next_batch, since_ts FROM sync_state WHERE id=1")
      .get() as { next_batch: string; since_ts: number } | undefined;
    return r ? { nextBatch: r.next_batch, sinceTs: r.since_ts } : null;
  }
  putSyncState(nextBatch: string, sinceTs: number): void {
    this.db
      .prepare(
        `INSERT INTO sync_state(id, next_batch, since_ts) VALUES (1,?,?)
         ON CONFLICT(id) DO UPDATE SET next_batch=excluded.next_batch, since_ts=excluded.since_ts`,
      )
      .run(nextBatch, sinceTs);
  }

  hasSeen(eventId: string): boolean {
    const r = this.db.prepare("SELECT 1 AS n FROM seen_events WHERE event_id=?").get(eventId);
    return r !== undefined;
  }
  markSeen(eventId: string, nowMs: number): void {
    this.db
      .prepare(
        `INSERT INTO seen_events(event_id, seen_at) VALUES (?,?)
         ON CONFLICT(event_id) DO UPDATE SET seen_at=excluded.seen_at`,
      )
      .run(eventId, nowMs);
  }
  pruneSeen(nowMs: number, ttlMs: number): number {
    const res = this.db.prepare("DELETE FROM seen_events WHERE seen_at < ?").run(nowMs - ttlMs);
    return Number(res.changes);
  }

  putHubMap(row: HubMapRow): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO hub_map(portal_event_id, hub_event_id, portal_room_id, hub_room_id, platform, remote_conversation_id, created_at)
         VALUES (?,?,?,?,?,?,?)`,
      )
      .run(row.portalEventId, row.hubEventId, row.portalRoomId, row.hubRoomId, row.platform, row.remoteConversationId, row.createdAt);
  }
  getHubMapByPortalEvent(portalEventId: string): HubMapRow | null {
    const r = this.db
      .prepare("SELECT portal_event_id, hub_event_id, portal_room_id, hub_room_id, platform, remote_conversation_id, created_at FROM hub_map WHERE portal_event_id=?")
      .get(portalEventId) as HubMapDbRow | undefined;
    return r ? toHubMap(r) : null;
  }
  getHubMapByHubEvent(hubEventId: string): HubMapRow | null {
    const r = this.db
      .prepare("SELECT portal_event_id, hub_event_id, portal_room_id, hub_room_id, platform, remote_conversation_id, created_at FROM hub_map WHERE hub_event_id=? LIMIT 1")
      .get(hubEventId) as HubMapDbRow | undefined;
    return r ? toHubMap(r) : null;
  }

  enqueueOutbound(row: OutboundRow): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO outbound_map(${OUTBOUND_COLS})
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        row.hubEventId, row.portalRoomId, row.platform, row.originalHubSender,
        row.originalHubEventId, row.correlationId, row.outboundRemoteMessageId,
        row.portalEventId, row.state, row.attempts, row.nextAttemptAt, row.createdAt,
      );
  }
  private outboundRow(hubEventId: string): OutboundRow | null {
    const r = this.db
      .prepare(`SELECT ${OUTBOUND_COLS} FROM outbound_map WHERE hub_event_id=?`)
      .get(hubEventId) as OutboundDbRow | undefined;
    return r ? toOutbound(r) : null;
  }
  getOutbound(hubEventId: string): OutboundRow | null {
    return this.outboundRow(hubEventId);
  }
  getOutboundByCorrelation(correlationId: string): OutboundRow | null {
    const r = this.db
      .prepare(`SELECT ${OUTBOUND_COLS} FROM outbound_map WHERE correlation_id=? LIMIT 1`)
      .get(correlationId) as OutboundDbRow | undefined;
    return r ? toOutbound(r) : null;
  }
  getOutboundByPortalEvent(portalEventId: string): OutboundRow | null {
    const r = this.db
      .prepare(`SELECT ${OUTBOUND_COLS} FROM outbound_map WHERE portal_event_id=? LIMIT 1`)
      .get(portalEventId) as OutboundDbRow | undefined;
    return r ? toOutbound(r) : null;
  }
  updateOutbound(hubEventId: string, patch: OutboundPatch): void {
    const sets: string[] = [];
    const params: (string | number | null)[] = [];
    if (patch.state !== undefined) { sets.push("state=?"); params.push(patch.state); }
    if (patch.attempts !== undefined) { sets.push("attempts=?"); params.push(patch.attempts); }
    if (patch.nextAttemptAt !== undefined) { sets.push("next_attempt_at=?"); params.push(patch.nextAttemptAt); }
    if (patch.outboundRemoteMessageId !== undefined) {
      sets.push("outbound_remote_message_id=?"); params.push(patch.outboundRemoteMessageId);
    }
    if (patch.portalEventId !== undefined) { sets.push("portal_event_id=?"); params.push(patch.portalEventId); }
    if (sets.length === 0) return;
    params.push(hubEventId);
    this.db.prepare(`UPDATE outbound_map SET ${sets.join(", ")} WHERE hub_event_id=?`).run(...params);
  }
  listOutboundDue(nowMs: number, limit: number): OutboundRow[] {
    const rows = this.db
      .prepare(
        `SELECT ${OUTBOUND_COLS} FROM outbound_map
         WHERE state IN ('queued','failed_retriable') AND next_attempt_at <= ?
         ORDER BY created_at ASC, hub_event_id ASC LIMIT ?`,
      )
      .all(nowMs, limit) as OutboundDbRow[];
    return rows.map(toOutbound);
  }

  putHubPortal(row: HubPortalRow): void {
    this.db
      .prepare(
        `INSERT INTO hub_portals(portal_room_id, hub_room_id, platform, remote_conversation_id) VALUES (?,?,?,?)
         ON CONFLICT(portal_room_id) DO UPDATE SET
           hub_room_id=excluded.hub_room_id, platform=excluded.platform,
           remote_conversation_id=excluded.remote_conversation_id`,
      )
      .run(row.portalRoomId, row.hubRoomId, row.platform, row.remoteConversationId);
  }
  getHubPortal(portalRoomId: string): HubPortalRow | null {
    const r = this.db
      .prepare("SELECT portal_room_id, hub_room_id, platform, remote_conversation_id FROM hub_portals WHERE portal_room_id=?")
      .get(portalRoomId) as HubPortalDbRow | undefined;
    return r ? toHubPortal(r) : null;
  }
  listHubPortals(hubRoomId: string): HubPortalRow[] {
    const rows = this.db
      .prepare("SELECT portal_room_id, hub_room_id, platform, remote_conversation_id FROM hub_portals WHERE hub_room_id=? ORDER BY platform ASC, portal_room_id ASC")
      .all(hubRoomId) as HubPortalDbRow[];
    return rows.map(toHubPortal);
  }
  removeHubPortal(portalRoomId: string): void {
    this.db.prepare("DELETE FROM hub_portals WHERE portal_room_id=?").run(portalRoomId);
  }

  getHubState(hubRoomId: string): HubStateRow | null {
    const r = this.db
      .prepare("SELECT hub_room_id, created_by, created_at, bot_token_id FROM hub_state WHERE hub_room_id=?")
      .get(hubRoomId) as { hub_room_id: string; created_by: string; created_at: number; bot_token_id: string } | undefined;
    return r ? { hubRoomId: r.hub_room_id, createdBy: r.created_by, createdAt: r.created_at, botTokenId: r.bot_token_id } : null;
  }
  putHubState(row: HubStateRow): void {
    this.db
      .prepare(
        `INSERT INTO hub_state(hub_room_id, created_by, created_at, bot_token_id) VALUES (?,?,?,?)
         ON CONFLICT(hub_room_id) DO UPDATE SET
           created_by=excluded.created_by, created_at=excluded.created_at, bot_token_id=excluded.bot_token_id`,
      )
      .run(row.hubRoomId, row.createdBy, row.createdAt, row.botTokenId);
  }

  addDeadLetter(payload: string, reason: string, failedAt: number): number {
    const res = this.db
      .prepare("INSERT INTO dead_letter(payload, reason, failed_at) VALUES (?,?,?)")
      .run(payload, reason, failedAt);
    return Number(res.lastInsertRowid);
  }
  listDeadLetter(limit: number): DeadLetterRow[] {
    const rows = this.db
      .prepare("SELECT id, payload, reason, failed_at FROM dead_letter ORDER BY id ASC LIMIT ?")
      .all(limit) as { id: number; payload: string; reason: string; failed_at: number }[];
    return rows.map((r) => ({ id: r.id, payload: r.payload, reason: r.reason, failedAt: r.failed_at }));
  }

  close(): void {
    this.db.close();
  }
}
