/**
 * AMSS DEDUP-* : two-layer dedup (adapter echo + bridge replay) + send idempotency.
 */
import { createHash } from "node:crypto";
import type { Platform } from "./types.js";
import type { MappingStore } from "./store.js";

export interface DedupConfig {
  ttlMs: number;
}

export const DEFAULT_DEDUP_CONFIG: DedupConfig = { ttlMs: 24 * 60 * 60 * 1000 };

export class Deduper {
  constructor(private store: MappingStore, private cfg: DedupConfig = DEFAULT_DEDUP_CONFIG) {}

  /** DEDUP-1: inbound replay within TTL. */
  isInboundDuplicate(platform: Platform, remoteMessageId: string, nowMs: number): boolean {
    return this.store.dedupCheck(platform, remoteMessageId, "in", nowMs, this.cfg.ttlMs);
  }
  markInbound(platform: Platform, remoteMessageId: string, nowMs: number): void {
    this.store.dedupMark(platform, remoteMessageId, "in", nowMs);
  }

  /** DEDUP-2: swallow the platform's echo of our own outbound send. */
  isOwnEcho(platform: Platform, remoteMessageId: string, nowMs: number): boolean {
    return this.store.dedupCheck(platform, remoteMessageId, "out", nowMs, this.cfg.ttlMs);
  }
  markOutboundEcho(platform: Platform, remoteMessageId: string, nowMs: number): void {
    this.store.dedupMark(platform, remoteMessageId, "out", nowMs);
  }

  /** DEDUP-5: TTL prune. */
  prune(nowMs: number): number {
    return this.store.dedupPrune(nowMs, this.cfg.ttlMs);
  }
}

/** DEDUP-4: sha256(scope + peerId + logicalId) send idempotency key. */
export function sendIdempotencyKey(scope: string, peerId: string, logicalId: string): string {
  return createHash("sha256").update(scope + peerId + logicalId).digest("hex");
}
