/**
 * MemoryRelayStore: the offline reference {@link RelayStore} impl.
 *
 * Used by the test suite (no native deps, fully deterministic) and as the
 * behavioural spec the SQLite impl must match exactly — mirroring core's
 * `MemoryMappingStore` ↔ `SqliteMappingStore` relationship.
 */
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

/** States that are still eligible for a retry drain (design02 Part I). */
const RETRIABLE_STATES = new Set(["queued", "failed_retriable"]);

export class MemoryRelayStore implements RelayStore {
  private syncState: SyncStateRow | null = null;
  private readonly seen = new Map<string, number>();
  private readonly hubMapByPortal = new Map<string, HubMapRow>();
  private readonly hubMapByHub = new Map<string, HubMapRow>();
  private readonly outbound = new Map<string, OutboundRow>();
  private readonly hubPortals = new Map<string, HubPortalRow>();
  private readonly hubState = new Map<string, HubStateRow>();
  private readonly deadLetter: DeadLetterRow[] = [];
  private deadLetterSeq = 0;
  private closed = false;

  getSyncState(): SyncStateRow | null {
    return this.syncState;
  }
  putSyncState(nextBatch: string, sinceTs: number): void {
    this.syncState = { nextBatch, sinceTs };
  }

  hasSeen(eventId: string): boolean {
    return this.seen.has(eventId);
  }
  markSeen(eventId: string, nowMs: number): void {
    this.seen.set(eventId, nowMs);
  }
  pruneSeen(nowMs: number, ttlMs: number): number {
    let n = 0;
    for (const [id, seenAt] of this.seen) {
      if (nowMs - seenAt > ttlMs) {
        this.seen.delete(id);
        n++;
      }
    }
    return n;
  }

  putHubMap(row: HubMapRow): void {
    this.hubMapByPortal.set(row.portalEventId, { ...row });
    this.hubMapByHub.set(row.hubEventId, { ...row });
  }
  getHubMapByPortalEvent(portalEventId: string): HubMapRow | null {
    const r = this.hubMapByPortal.get(portalEventId);
    return r ? { ...r } : null;
  }
  getHubMapByHubEvent(hubEventId: string): HubMapRow | null {
    const r = this.hubMapByHub.get(hubEventId);
    return r ? { ...r } : null;
  }

  enqueueOutbound(row: OutboundRow): void {
    this.outbound.set(row.hubEventId, { ...row });
  }
  getOutbound(hubEventId: string): OutboundRow | null {
    const r = this.outbound.get(hubEventId);
    return r ? { ...r } : null;
  }
  getOutboundByCorrelation(correlationId: string): OutboundRow | null {
    for (const r of this.outbound.values()) {
      if (r.correlationId === correlationId) return { ...r };
    }
    return null;
  }
  getOutboundByPortalEvent(portalEventId: string): OutboundRow | null {
    for (const r of this.outbound.values()) {
      if (r.portalEventId === portalEventId) return { ...r };
    }
    return null;
  }
  updateOutbound(hubEventId: string, patch: OutboundPatch): void {
    const cur = this.outbound.get(hubEventId);
    if (!cur) return;
    const next: OutboundRow = { ...cur };
    if (patch.state !== undefined) next.state = patch.state;
    if (patch.attempts !== undefined) next.attempts = patch.attempts;
    if (patch.nextAttemptAt !== undefined) next.nextAttemptAt = patch.nextAttemptAt;
    if (patch.outboundRemoteMessageId !== undefined) {
      next.outboundRemoteMessageId = patch.outboundRemoteMessageId;
    }
    if (patch.portalEventId !== undefined) next.portalEventId = patch.portalEventId;
    this.outbound.set(hubEventId, next);
  }
  listOutboundDue(nowMs: number, limit: number): OutboundRow[] {
    const due: OutboundRow[] = [];
    for (const r of this.outbound.values()) {
      if (RETRIABLE_STATES.has(r.state) && r.nextAttemptAt <= nowMs) due.push({ ...r });
    }
    due.sort((a, b) => a.createdAt - b.createdAt || a.hubEventId.localeCompare(b.hubEventId));
    return due.slice(0, limit);
  }

  putHubPortal(row: HubPortalRow): void {
    this.hubPortals.set(row.portalRoomId, { ...row });
  }
  getHubPortal(portalRoomId: string): HubPortalRow | null {
    const r = this.hubPortals.get(portalRoomId);
    return r ? { ...r } : null;
  }
  listHubPortals(hubRoomId: string): HubPortalRow[] {
    const out: HubPortalRow[] = [];
    for (const r of this.hubPortals.values()) {
      if (r.hubRoomId === hubRoomId) out.push({ ...r });
    }
    out.sort((a, b) => a.platform.localeCompare(b.platform) || a.portalRoomId.localeCompare(b.portalRoomId));
    return out;
  }
  removeHubPortal(portalRoomId: string): void {
    this.hubPortals.delete(portalRoomId);
  }

  getHubState(hubRoomId: string): HubStateRow | null {
    const r = this.hubState.get(hubRoomId);
    return r ? { ...r } : null;
  }
  putHubState(row: HubStateRow): void {
    this.hubState.set(row.hubRoomId, { ...row });
  }

  addDeadLetter(payload: string, reason: string, failedAt: number): number {
    const id = ++this.deadLetterSeq;
    this.deadLetter.push({ id, payload, reason, failedAt });
    return id;
  }
  listDeadLetter(limit: number): DeadLetterRow[] {
    return this.deadLetter.slice(0, limit).map((r) => ({ ...r }));
  }

  close(): void {
    this.closed = true;
  }
  /** Test helper: true once {@link close} has been called. */
  isClosed(): boolean {
    return this.closed;
  }
}
