/**
 * RelayStore contract (design02 Part I — durable state model).
 *
 * The Hub Relay must NOT rely on in-memory state. This is the persistence port;
 * {@link ./memory-store.ts} is the offline reference impl (tests) and
 * {@link ./sqlite-store.ts} is the durable production impl (better-sqlite3, WAL),
 * mirroring core's `MappingStore` / `SqliteMappingStore` split.
 *
 * Tables (design02 Part I):
 *   sync_state, seen_events, hub_map, outbound_map, hub_portals, hub_state,
 *   dead_letter.
 */
import type { Platform } from "@matrix-china-im/core";
import type { OutboundState } from "../types.js";

/** `/sync` resume cursor. */
export interface SyncStateRow {
  nextBatch: string;
  sinceTs: number;
}

/**
 * Inbound correlation: a mirrored portal event ↔ the hub event it was forwarded
 * as. Used to rewrite `m.in_reply_to` references and to resolve hub replies back
 * to their originating portal (design02 Part G/H).
 */
export interface HubMapRow {
  portalEventId: string;
  hubEventId: string;
  portalRoomId: string;
  hubRoomId: string;
  platform: Platform;
  remoteConversationId: string | null;
  createdAt: number;
}

/**
 * Outbound state + retry row (design02 Part I state machine). Keyed on the hub
 * event id being answered. `correlationId` links hub event → portal send → echo;
 * `portalEventId` is the event id Synapse returned for the relay's portal send.
 */
export interface OutboundRow {
  hubEventId: string;
  portalRoomId: string;
  platform: Platform;
  originalHubSender: string;
  originalHubEventId: string;
  correlationId: string;
  outboundRemoteMessageId: string | null;
  portalEventId: string | null;
  state: OutboundState;
  attempts: number;
  nextAttemptAt: number;
  createdAt: number;
}

/** Mutable fields of an outbound row (state-machine transitions). */
export interface OutboundPatch {
  state?: OutboundState;
  attempts?: number;
  nextAttemptAt?: number;
  outboundRemoteMessageId?: string | null;
  portalEventId?: string | null;
}

/** Team grouping: which portals are merged into which hub. */
export interface HubPortalRow {
  hubRoomId: string;
  portalRoomId: string;
  platform: Platform;
  remoteConversationId: string | null;
}

/** Idempotent hub-creation record (design02 Part T). */
export interface HubStateRow {
  hubRoomId: string;
  createdBy: string;
  createdAt: number;
  botTokenId: string;
}

/** Terminal-failure record (design02 Part I/J). */
export interface DeadLetterRow {
  id: number;
  payload: string;
  reason: string;
  failedAt: number;
}

/** The durable persistence port. Both impls must satisfy this exactly. */
export interface RelayStore {
  // --- /sync resume ---------------------------------------------------------
  getSyncState(): SyncStateRow | null;
  putSyncState(nextBatch: string, sinceTs: number): void;

  // --- seen_events (inbound dedup, TTL-pruned) ------------------------------
  hasSeen(eventId: string): boolean;
  markSeen(eventId: string, nowMs: number): void;
  pruneSeen(nowMs: number, ttlMs: number): number;

  // --- hub_map (portal event <-> hub event) ---------------------------------
  putHubMap(row: HubMapRow): void;
  getHubMapByPortalEvent(portalEventId: string): HubMapRow | null;
  getHubMapByHubEvent(hubEventId: string): HubMapRow | null;

  // --- outbound_map (state machine + retry) ---------------------------------
  enqueueOutbound(row: OutboundRow): void;
  getOutbound(hubEventId: string): OutboundRow | null;
  getOutboundByCorrelation(correlationId: string): OutboundRow | null;
  getOutboundByPortalEvent(portalEventId: string): OutboundRow | null;
  updateOutbound(hubEventId: string, patch: OutboundPatch): void;
  /** Rows whose `nextAttemptAt <= nowMs` and are still in a retriable state. */
  listOutboundDue(nowMs: number, limit: number): OutboundRow[];

  // --- hub_portals (team grouping) ------------------------------------------
  putHubPortal(row: HubPortalRow): void;
  getHubPortal(portalRoomId: string): HubPortalRow | null;
  listHubPortals(hubRoomId: string): HubPortalRow[];
  removeHubPortal(portalRoomId: string): void;

  // --- hub_state (idempotent creation) --------------------------------------
  getHubState(hubRoomId: string): HubStateRow | null;
  putHubState(row: HubStateRow): void;

  // --- dead_letter ----------------------------------------------------------
  addDeadLetter(payload: string, reason: string, failedAt: number): number;
  listDeadLetter(limit: number): DeadLetterRow[];

  close(): void;
}
