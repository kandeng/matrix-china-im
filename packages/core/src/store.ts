/**
 * MappingStore contract (DESIGN.md Part H). The SQLite-backed implementation lands
 * in a later M1 batch; MemoryMappingStore is the offline reference/test double that
 * satisfies the same atomic-upsert contract.
 */
import type { Platform } from "./types.js";

export type Direction = "in" | "out";

export interface PortalRow {
  platform: Platform;
  remoteConversationId: string;
  matrixRoomId: string;
  createdAt: number;
}

export interface GhostRow {
  platform: Platform;
  remoteUserId: string;
  matrixUserId: string;
  displayName: string;
  avatarUrl: string | null;
  updatedAt: number;
  lastSeenAt: number;
}

export interface EventMappingRow {
  platform: Platform;
  remoteMessageId: string;
  matrixEventId: string;
  direction: Direction;
  createdAt: number;
}

export interface OutboxEnqueue {
  platform: Platform;
  remoteConversationId: string;
  payloadJson: string;
  createdAt: number;
  nextAttemptAt: number;
}

export interface OutboxRow extends OutboxEnqueue {
  id: number;
  attempts: number;
}

export interface SessionRow {
  platform: Platform;
  accountId: string;
  stateJson: string;
  updatedAt: number;
}

export interface MappingStore {
  upsertPortal(row: PortalRow): PortalRow; // atomic + idempotent (ID-2)
  getPortalByRemote(platform: Platform, remoteConversationId: string): PortalRow | null;
  getPortalByRoom(matrixRoomId: string): PortalRow | null;
  portalCount(): number;
  /** M6 `!list-portals`: every mapped portal, ordered by (platform, remoteConversationId). */
  listPortals(): PortalRow[];

  upsertGhost(row: GhostRow): GhostRow; // atomic + idempotent (ID-1)
  getGhost(platform: Platform, remoteUserId: string): GhostRow | null;

  putEventMapping(row: EventMappingRow): void;
  getMatrixEventId(platform: Platform, remoteMessageId: string): string | null; // QUOTE-1
  getRemoteMessageId(matrixEventId: string): { platform: Platform; remoteMessageId: string } | null; // QUOTE-3

  dedupCheck(platform: Platform, remoteMessageId: string, direction: Direction, nowMs: number, ttlMs: number): boolean;
  dedupMark(platform: Platform, remoteMessageId: string, direction: Direction, nowMs: number): void;
  dedupPrune(nowMs: number, ttlMs: number): number; // DEDUP-5

  outboxEnqueue(row: OutboxEnqueue): number;
  outboxDue(nowMs: number, limit: number): OutboxRow[]; // per-conversation FIFO
  outboxUpdate(id: number, attempts: number, nextAttemptAt: number): void;
  outboxRemove(id: number): void;
  /**
   * M6 `!retry-failed`: re-drive exhausted/terminal outbox rows by resetting
   * `attempts` to 0 and `nextAttemptAt` to `nowMs` (so the next tick re-tries
   * them). Returns how many rows were re-queued.
   */
  outboxRequeueFailed(nowMs: number): number;

  putSession(row: SessionRow): void;
  getSession(platform: Platform, accountId: string): SessionRow | null;

  close(): void;
}
