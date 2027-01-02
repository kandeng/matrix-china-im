/**
 * `/health` computation (design.md Part I.1). Pure logic: folds per-adapter
 * liveness + Synapse/ffmpeg reachability into an operator-facing status. The
 * runtime HTTP layer (M5) serves the report; the systemd watchdog and control
 * room consume the same shape.
 */
import type { Platform } from "./types.js";

export type HealthStatus = "ok" | "degraded" | "stalled";

export interface AdapterHealthInput {
  connected: boolean;
  /** Session expired / logged-out / kicked (D.3.1). */
  loggedOut?: boolean;
  /** ms since epoch of the last inbound event (I.1 lastEventAt). */
  lastEventAt?: number;
  lastError?: string;
  accounts: number;
  /** In-process auth/connection probe is failing (I.1 (2)). */
  probeFailing?: boolean;
  cursorLag?: number;
  outboxDepth?: number;
  inflightJobs?: number;
}

export interface AdapterHealth {
  status: HealthStatus;
  connected: boolean;
  loggedOut: boolean;
  lastEventAt: number | null;
  lastError: string | null;
  accounts: number;
  cursorLag: number | null;
  outboxDepth: number | null;
  inflightJobs: number | null;
}

export interface HealthInput {
  /** Synapse reachable/registered (I.2: `synapse:false` until connected). */
  synapse: boolean;
  /** ffmpeg present (I.4: false → transcode degrades, not fatal). */
  ffmpeg?: boolean;
  nowMs: number;
  /** `health_stall_threshold_ms`. */
  stallThresholdMs: number;
  adapters: Partial<Record<Platform, AdapterHealthInput>>;
}

export interface HealthReport {
  status: HealthStatus;
  /** 200 when ok, 503 when degraded/stalled (I.1). */
  httpStatus: 200 | 503;
  synapse: boolean;
  ffmpeg: boolean;
  adapters: Record<string, AdapterHealth>;
}

/**
 * I.1: an adapter is `stalled` when NOT connected OR logged-out OR
 * (`lastEventAt` older than the threshold AND the probe is failing). Silence
 * alone is never a stall (WeChat is legitimately quiet).
 */
export function computeAdapterHealth(
  a: AdapterHealthInput,
  nowMs: number,
  stallThresholdMs: number,
): AdapterHealth {
  const stale =
    a.lastEventAt != null &&
    nowMs - a.lastEventAt > stallThresholdMs &&
    a.probeFailing === true;
  const stalled = !a.connected || a.loggedOut === true || stale;
  return {
    status: stalled ? "stalled" : "ok",
    connected: a.connected,
    loggedOut: a.loggedOut === true,
    lastEventAt: a.lastEventAt ?? null,
    lastError: a.lastError ?? null,
    accounts: a.accounts,
    cursorLag: a.cursorLag ?? null,
    outboxDepth: a.outboxDepth ?? null,
    inflightJobs: a.inflightJobs ?? null,
  };
}

/** Fold every adapter + Synapse/ffmpeg into the overall report. */
export function computeHealth(input: HealthInput): HealthReport {
  const adapters: Record<string, AdapterHealth> = {};
  let anyStalled = false;
  for (const [platform, a] of Object.entries(input.adapters)) {
    if (!a) continue;
    const h = computeAdapterHealth(a, input.nowMs, input.stallThresholdMs);
    adapters[platform] = h;
    if (h.status === "stalled") anyStalled = true;
  }

  let status: HealthStatus;
  if (anyStalled) status = "stalled";
  else if (!input.synapse) status = "degraded";
  else status = "ok";

  return {
    status,
    httpStatus: status === "ok" ? 200 : 503,
    synapse: input.synapse,
    ffmpeg: input.ffmpeg ?? true,
    adapters,
  };
}
