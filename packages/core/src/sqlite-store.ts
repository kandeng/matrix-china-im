/**
 * SqliteMappingStore: the durable, production MappingStore (DESIGN.md Part H).
 * One SQLite file per bridge, WAL journalled. Portal/ghost creation is a single
 * atomic statement (INSERT OR IGNORE / ON CONFLICT) so it is idempotent and
 * race-safe (ID-1/ID-2), matching MemoryMappingStore semantics exactly.
 *
 * Uses better-sqlite3 v13 (requires Node >=22; CI runs Node 22). v13 bundles
 * prebuilt N-API binaries under `prebuilds/` and selects one at require-time by
 * platform — no install-time download, no node-gyp compile, and no pnpm
 * `onlyBuiltDependencies` entry (an allowlist entry triggers a spurious build).
 */
import Database from "better-sqlite3";
import type { Platform } from "./types.js";
import type {
  MappingStore, PortalRow, GhostRow, EventMappingRow, OutboxEnqueue, OutboxRow,
  SessionRow, Direction,
} from "./store.js";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS portal_rooms (
  platform               TEXT NOT NULL,
  remote_conversation_id TEXT NOT NULL,
  matrix_room_id         TEXT NOT NULL,
  created_at             INTEGER NOT NULL,
  PRIMARY KEY (platform, remote_conversation_id)
);
CREATE INDEX IF NOT EXISTS idx_portal_rooms_room ON portal_rooms(matrix_room_id);
CREATE TABLE IF NOT EXISTS ghost_users (
  platform       TEXT NOT NULL,
  remote_user_id TEXT NOT NULL,
  matrix_user_id TEXT NOT NULL,
  display_name   TEXT NOT NULL,
  avatar_url     TEXT,
  updated_at     INTEGER NOT NULL,
  last_seen_at   INTEGER NOT NULL,
  PRIMARY KEY (platform, remote_user_id)
);
CREATE TABLE IF NOT EXISTS event_mapping (
  platform          TEXT NOT NULL,
  remote_message_id TEXT NOT NULL,
  matrix_event_id   TEXT NOT NULL,
  direction         TEXT NOT NULL,
  created_at        INTEGER NOT NULL,
  PRIMARY KEY (platform, remote_message_id)
);
CREATE INDEX IF NOT EXISTS idx_event_mapping_event ON event_mapping(matrix_event_id);
CREATE TABLE IF NOT EXISTS dedup (
  platform          TEXT NOT NULL,
  remote_message_id TEXT NOT NULL,
  direction         TEXT NOT NULL,
  seen_at           INTEGER NOT NULL,
  PRIMARY KEY (platform, remote_message_id, direction)
);
CREATE TABLE IF NOT EXISTS outbox (
  id                     INTEGER PRIMARY KEY AUTOINCREMENT,
  platform               TEXT NOT NULL,
  remote_conversation_id TEXT NOT NULL,
  payload_json           TEXT NOT NULL,
  attempts               INTEGER NOT NULL DEFAULT 0,
  next_attempt_at        INTEGER NOT NULL,
  created_at             INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_outbox_due ON outbox(next_attempt_at);
CREATE TABLE IF NOT EXISTS adapter_session (
  platform   TEXT NOT NULL,
  account_id TEXT NOT NULL,
  state_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (platform, account_id)
);
`;

interface PortalDbRow { platform: string; remote_conversation_id: string; matrix_room_id: string; created_at: number; }
interface GhostDbRow { platform: string; remote_user_id: string; matrix_user_id: string; display_name: string; avatar_url: string | null; updated_at: number; last_seen_at: number; }
interface OutboxDbRow { id: number; platform: string; remote_conversation_id: string; payload_json: string; attempts: number; next_attempt_at: number; created_at: number; }
interface SessionDbRow { platform: string; account_id: string; state_json: string; updated_at: number; }

function toPortal(r: PortalDbRow): PortalRow {
  return { platform: r.platform as Platform, remoteConversationId: r.remote_conversation_id, matrixRoomId: r.matrix_room_id, createdAt: r.created_at };
}
function toGhost(r: GhostDbRow): GhostRow {
  return { platform: r.platform as Platform, remoteUserId: r.remote_user_id, matrixUserId: r.matrix_user_id, displayName: r.display_name, avatarUrl: r.avatar_url, updatedAt: r.updated_at, lastSeenAt: r.last_seen_at };
}
function toOutbox(r: OutboxDbRow): OutboxRow {
  return { id: r.id, platform: r.platform as Platform, remoteConversationId: r.remote_conversation_id, payloadJson: r.payload_json, attempts: r.attempts, nextAttemptAt: r.next_attempt_at, createdAt: r.created_at };
}
function toSession(r: SessionDbRow): SessionRow {
  return { platform: r.platform as Platform, accountId: r.account_id, stateJson: r.state_json, updatedAt: r.updated_at };
}

export interface SqliteStoreOptions {
  /** Open read-only. */
  readonly?: boolean;
}

export class SqliteMappingStore implements MappingStore {
  private readonly db: Database.Database;

  constructor(path: string, opts: SqliteStoreOptions = {}) {
    this.db = new Database(path, { readonly: opts.readonly === true });
    if (path !== ":memory:") this.db.pragma("journal_mode = WAL");
    this.db.pragma("synchronous = NORMAL");
    this.db.exec(SCHEMA);
  }

  upsertPortal(row: PortalRow): PortalRow {
    const txn = this.db.transaction((): PortalRow => {
      this.db
        .prepare("INSERT OR IGNORE INTO portal_rooms(platform, remote_conversation_id, matrix_room_id, created_at) VALUES (?,?,?,?)")
        .run(row.platform, row.remoteConversationId, row.matrixRoomId, row.createdAt);
      return this.getPortalByRemote(row.platform, row.remoteConversationId) ?? row;
    });
    return txn();
  }
  getPortalByRemote(platform: Platform, remoteConversationId: string): PortalRow | null {
    const r = this.db
      .prepare("SELECT platform, remote_conversation_id, matrix_room_id, created_at FROM portal_rooms WHERE platform=? AND remote_conversation_id=?")
      .get(platform, remoteConversationId) as PortalDbRow | undefined;
    return r ? toPortal(r) : null;
  }
  getPortalByRoom(matrixRoomId: string): PortalRow | null {
    const r = this.db
      .prepare("SELECT platform, remote_conversation_id, matrix_room_id, created_at FROM portal_rooms WHERE matrix_room_id=? LIMIT 1")
      .get(matrixRoomId) as PortalDbRow | undefined;
    return r ? toPortal(r) : null;
  }
  portalCount(): number {
    const r = this.db.prepare("SELECT COUNT(*) AS n FROM portal_rooms").get() as { n: number };
    return r.n;
  }
  listPortals(): PortalRow[] {
    const rows = this.db
      .prepare("SELECT platform, remote_conversation_id, matrix_room_id, created_at FROM portal_rooms ORDER BY platform ASC, remote_conversation_id ASC")
      .all() as PortalDbRow[];
    return rows.map(toPortal);
  }

  upsertGhost(row: GhostRow): GhostRow {
    this.db
      .prepare(
        `INSERT INTO ghost_users(platform, remote_user_id, matrix_user_id, display_name, avatar_url, updated_at, last_seen_at)
         VALUES (?,?,?,?,?,?,?)
         ON CONFLICT(platform, remote_user_id) DO UPDATE SET
           display_name=excluded.display_name,
           avatar_url=excluded.avatar_url,
           updated_at=excluded.updated_at,
           last_seen_at=excluded.last_seen_at`,
      )
      .run(row.platform, row.remoteUserId, row.matrixUserId, row.displayName, row.avatarUrl, row.updatedAt, row.lastSeenAt);
    return this.getGhost(row.platform, row.remoteUserId) ?? row;
  }
  getGhost(platform: Platform, remoteUserId: string): GhostRow | null {
    const r = this.db
      .prepare("SELECT platform, remote_user_id, matrix_user_id, display_name, avatar_url, updated_at, last_seen_at FROM ghost_users WHERE platform=? AND remote_user_id=?")
      .get(platform, remoteUserId) as GhostDbRow | undefined;
    return r ? toGhost(r) : null;
  }

  putEventMapping(row: EventMappingRow): void {
    this.db
      .prepare("INSERT OR REPLACE INTO event_mapping(platform, remote_message_id, matrix_event_id, direction, created_at) VALUES (?,?,?,?,?)")
      .run(row.platform, row.remoteMessageId, row.matrixEventId, row.direction, row.createdAt);
  }
  getMatrixEventId(platform: Platform, remoteMessageId: string): string | null {
    const r = this.db
      .prepare("SELECT matrix_event_id FROM event_mapping WHERE platform=? AND remote_message_id=?")
      .get(platform, remoteMessageId) as { matrix_event_id: string } | undefined;
    return r ? r.matrix_event_id : null;
  }
  getRemoteMessageId(matrixEventId: string): { platform: Platform; remoteMessageId: string } | null {
    const r = this.db
      .prepare("SELECT platform, remote_message_id FROM event_mapping WHERE matrix_event_id=? LIMIT 1")
      .get(matrixEventId) as { platform: string; remote_message_id: string } | undefined;
    return r ? { platform: r.platform as Platform, remoteMessageId: r.remote_message_id } : null;
  }

  dedupCheck(platform: Platform, remoteMessageId: string, direction: Direction, nowMs: number, ttlMs: number): boolean {
    const r = this.db
      .prepare("SELECT seen_at FROM dedup WHERE platform=? AND remote_message_id=? AND direction=?")
      .get(platform, remoteMessageId, direction) as { seen_at: number } | undefined;
    if (!r) return false;
    return nowMs - r.seen_at <= ttlMs;
  }
  dedupMark(platform: Platform, remoteMessageId: string, direction: Direction, nowMs: number): void {
    this.db
      .prepare(
        `INSERT INTO dedup(platform, remote_message_id, direction, seen_at) VALUES (?,?,?,?)
         ON CONFLICT(platform, remote_message_id, direction) DO UPDATE SET seen_at=excluded.seen_at`,
      )
      .run(platform, remoteMessageId, direction, nowMs);
  }
  dedupPrune(nowMs: number, ttlMs: number): number {
    const res = this.db.prepare("DELETE FROM dedup WHERE seen_at < ?").run(nowMs - ttlMs);
    return Number(res.changes);
  }

  outboxEnqueue(row: OutboxEnqueue): number {
    const res = this.db
      .prepare("INSERT INTO outbox(platform, remote_conversation_id, payload_json, attempts, next_attempt_at, created_at) VALUES (?,?,?,0,?,?)")
      .run(row.platform, row.remoteConversationId, row.payloadJson, row.nextAttemptAt, row.createdAt);
    return Number(res.lastInsertRowid);
  }
  outboxDue(nowMs: number, limit: number): OutboxRow[] {
    const rows = this.db
      .prepare("SELECT id, platform, remote_conversation_id, payload_json, attempts, next_attempt_at, created_at FROM outbox WHERE next_attempt_at <= ? ORDER BY remote_conversation_id ASC, created_at ASC, id ASC LIMIT ?")
      .all(nowMs, limit) as OutboxDbRow[];
    return rows.map(toOutbox);
  }
  outboxUpdate(id: number, attempts: number, nextAttemptAt: number): void {
    this.db.prepare("UPDATE outbox SET attempts=?, next_attempt_at=? WHERE id=?").run(attempts, nextAttemptAt, id);
  }
  outboxRemove(id: number): void {
    this.db.prepare("DELETE FROM outbox WHERE id=?").run(id);
  }
  outboxRequeueFailed(nowMs: number): number {
    const res = this.db
      .prepare("UPDATE outbox SET attempts=0, next_attempt_at=? WHERE attempts > 0")
      .run(nowMs);
    return Number(res.changes);
  }

  putSession(row: SessionRow): void {
    this.db
      .prepare(
        `INSERT INTO adapter_session(platform, account_id, state_json, updated_at) VALUES (?,?,?,?)
         ON CONFLICT(platform, account_id) DO UPDATE SET state_json=excluded.state_json, updated_at=excluded.updated_at`,
      )
      .run(row.platform, row.accountId, row.stateJson, row.updatedAt);
  }
  getSession(platform: Platform, accountId: string): SessionRow | null {
    const r = this.db
      .prepare("SELECT platform, account_id, state_json, updated_at FROM adapter_session WHERE platform=? AND account_id=?")
      .get(platform, accountId) as SessionDbRow | undefined;
    return r ? toSession(r) : null;
  }

  close(): void {
    this.db.close();
  }
}
