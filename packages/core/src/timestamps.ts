/**
 * AMSS TS-* : timestamps and ordering. All values are ms since epoch UTC (TS-1).
 */

export interface TimestampConfig {
  /** TS-3 future-skew rejection threshold. */
  maxFutureSkewMs: number;
  /** TS-4 catch-up window on (re)connect. */
  catchupWindowMs: number;
}

export const DEFAULT_TIMESTAMP_CONFIG: TimestampConfig = {
  maxFutureSkewMs: 60_000, // +60 s (TS-3)
  catchupWindowMs: 15 * 60_000, // 15 min (TS-4)
};

/** TS-2: prefer a valid remote createdAt, else the local receive time. */
export function resolveInboundTimestamp(
  remoteCreatedAt: number | null | undefined,
  localReceiveMs: number,
): number {
  return typeof remoteCreatedAt === "number" && Number.isFinite(remoteCreatedAt)
    ? remoteCreatedAt
    : localReceiveMs;
}

/** TS-3: true when the event is unacceptably far in the future. */
export function isFutureSkew(
  ts: number,
  nowMs: number,
  cfg: TimestampConfig = DEFAULT_TIMESTAMP_CONFIG,
): boolean {
  return ts > nowMs + cfg.maxFutureSkewMs;
}

/** TS-4: true when the event falls inside the catch-up window. */
export function withinCatchupWindow(
  ts: number,
  nowMs: number,
  cfg: TimestampConfig = DEFAULT_TIMESTAMP_CONFIG,
): boolean {
  return ts >= nowMs - cfg.catchupWindowMs && ts <= nowMs + cfg.maxFutureSkewMs;
}

export interface Orderable {
  timestamp: number;
  remoteMessageId: string;
}

/** TS-5: per-conversation ordering; ties broken by remoteMessageId. */
export function compareConversationOrder(a: Orderable, b: Orderable): number {
  if (a.timestamp !== b.timestamp) return a.timestamp - b.timestamp;
  if (a.remoteMessageId < b.remoteMessageId) return -1;
  if (a.remoteMessageId > b.remoteMessageId) return 1;
  return 0;
}
