/**
 * MemoryMappingStore: offline, deterministic reference implementation of MappingStore.
 * JS is single-threaded and every method is synchronous, so each upsert is atomic;
 * "first writer wins" gives portal/ghost idempotency under race (ID-1/ID-2).
 */
import type { Platform } from "./types.js";
import type {
  MappingStore, PortalRow, GhostRow, EventMappingRow, OutboxEnqueue, OutboxRow,
  SessionRow, Direction,
} from "./store.js";

const SEP = "\u0000";
const pkey = (p: Platform, id: string) => `${p}${SEP}${id}`;
const dkey = (p: Platform, id: string, d: Direction) => `${p}${SEP}${id}${SEP}${d}`;

export class MemoryMappingStore implements MappingStore {
  private portals = new Map<string, PortalRow>();
  private portalsByRoom = new Map<string, PortalRow>();
  private ghosts = new Map<string, GhostRow>();
  private emRemoteToEvent = new Map<string, string>();
  private emEventToRemote = new Map<string, { platform: Platform; remoteMessageId: string }>();
  private dedup = new Map<string, number>();
  private outbox = new Map<number, OutboxRow>();
  private sessions = new Map<string, SessionRow>();
  private seq = 0;

  upsertPortal(row: PortalRow): PortalRow {
    const k = pkey(row.platform, row.remoteConversationId);
    const existing = this.portals.get(k);
    if (existing) return existing; // idempotent: first writer wins
    this.portals.set(k, row);
    this.portalsByRoom.set(row.matrixRoomId, row);
    return row;
  }
  getPortalByRemote(platform: Platform, remoteConversationId: string): PortalRow | null {
    return this.portals.get(pkey(platform, remoteConversationId)) ?? null;
  }
  getPortalByRoom(matrixRoomId: string): PortalRow | null {
    return this.portalsByRoom.get(matrixRoomId) ?? null;
  }
  portalCount(): number {
    return this.portals.size;
  }
  listPortals(): PortalRow[] {
    return [...this.portals.values()].sort((a, b) => {
      if (a.platform !== b.platform) return a.platform < b.platform ? -1 : 1;
      if (a.remoteConversationId !== b.remoteConversationId) {
        return a.remoteConversationId < b.remoteConversationId ? -1 : 1;
      }
      return 0;
    });
  }

  upsertGhost(row: GhostRow): GhostRow {
    const k = pkey(row.platform, row.remoteUserId);
    const existing = this.ghosts.get(k);
    if (existing) {
      existing.displayName = row.displayName;
      existing.avatarUrl = row.avatarUrl;
      existing.updatedAt = row.updatedAt;
      existing.lastSeenAt = row.lastSeenAt;
      return existing;
    }
    this.ghosts.set(k, row);
    return row;
  }
  getGhost(platform: Platform, remoteUserId: string): GhostRow | null {
    return this.ghosts.get(pkey(platform, remoteUserId)) ?? null;
  }

  putEventMapping(row: EventMappingRow): void {
    this.emRemoteToEvent.set(pkey(row.platform, row.remoteMessageId), row.matrixEventId);
    this.emEventToRemote.set(row.matrixEventId, { platform: row.platform, remoteMessageId: row.remoteMessageId });
  }
  getMatrixEventId(platform: Platform, remoteMessageId: string): string | null {
    return this.emRemoteToEvent.get(pkey(platform, remoteMessageId)) ?? null;
  }
  getRemoteMessageId(matrixEventId: string): { platform: Platform; remoteMessageId: string } | null {
    return this.emEventToRemote.get(matrixEventId) ?? null;
  }

  dedupCheck(platform: Platform, remoteMessageId: string, direction: Direction, nowMs: number, ttlMs: number): boolean {
    const seenAt = this.dedup.get(dkey(platform, remoteMessageId, direction));
    if (seenAt === undefined) return false;
    return nowMs - seenAt <= ttlMs; // DEDUP-1
  }
  dedupMark(platform: Platform, remoteMessageId: string, direction: Direction, nowMs: number): void {
    this.dedup.set(dkey(platform, remoteMessageId, direction), nowMs);
  }
  dedupPrune(nowMs: number, ttlMs: number): number {
    let n = 0;
    for (const [k, seenAt] of this.dedup) {
      if (nowMs - seenAt > ttlMs) {
        this.dedup.delete(k);
        n++;
      }
    }
    return n; // DEDUP-5
  }

  outboxEnqueue(row: OutboxEnqueue): number {
    const id = ++this.seq;
    this.outbox.set(id, { ...row, id, attempts: 0 });
    return id;
  }
  outboxDue(nowMs: number, limit: number): OutboxRow[] {
    const due: OutboxRow[] = [];
    for (const row of this.outbox.values()) {
      if (row.nextAttemptAt <= nowMs) due.push(row);
    }
    due.sort((a, b) => {
      if (a.remoteConversationId !== b.remoteConversationId) return a.remoteConversationId < b.remoteConversationId ? -1 : 1;
      if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
      return a.id - b.id; // FIFO
    });
    return due.slice(0, limit);
  }
  outboxUpdate(id: number, attempts: number, nextAttemptAt: number): void {
    const row = this.outbox.get(id);
    if (row) {
      row.attempts = attempts;
      row.nextAttemptAt = nextAttemptAt;
    }
  }
  outboxRemove(id: number): void {
    this.outbox.delete(id);
  }
  outboxRequeueFailed(nowMs: number): number {
    let n = 0;
    for (const row of this.outbox.values()) {
      if (row.attempts > 0) {
        row.attempts = 0;
        row.nextAttemptAt = nowMs;
        n++;
      }
    }
    return n;
  }

  putSession(row: SessionRow): void {
    this.sessions.set(pkey(row.platform, row.accountId), row);
  }
  getSession(platform: Platform, accountId: string): SessionRow | null {
    return this.sessions.get(pkey(platform, accountId)) ?? null;
  }

  close(): void {
    this.portals.clear();
    this.portalsByRoom.clear();
    this.ghosts.clear();
    this.emRemoteToEvent.clear();
    this.emEventToRemote.clear();
    this.dedup.clear();
    this.outbox.clear();
    this.sessions.clear();
  }
}
