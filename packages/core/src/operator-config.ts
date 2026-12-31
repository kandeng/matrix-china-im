/**
 * Operator control & observability config (DESIGN.md I.1 / I.6 / I.11, M6).
 *
 * A single, shared, pure env loader for the cross-bridge M6 knobs — the same names
 * every bridge reads (`CONTROL_ROOM_*`, `METRICS_PROMETHEUS_ENABLED`,
 * `HEALTH_STALL_THRESHOLD_MS`) — so the TS boots (wecom/dingtalk) and, later, the
 * Rust wechat-bridge all resolve the identical operator posture. Kept in the core
 * (not duplicated per package) so there is one source of truth and one place to
 * hold TS↔Rust parity. Secrets never appear here (I.3): these are room ids, MXIDs,
 * power-level minimums, and toggles.
 */
import {
  DEFAULT_CONTROL_ROOM_AUTHZ,
  type ControlRoomAuthz,
} from "./control-room.js";

/** The resolved M6 operator config for one bridge. */
export interface OperatorConfig {
  /** I.11 control-room authorization posture. */
  authz: ControlRoomAuthz;
  /** I.6 Tier-2: serve `GET /metrics` (Prometheus text) on the loopback listener. */
  metricsPrometheusEnabled: boolean;
  /** I.1: `lastEventAt` older than this + a failing probe => `stalled`. */
  healthStallThresholdMs: number;
}

/** Environment variable names (unprefixed: shared by all three bridges). */
export const OPERATOR_ENV = {
  controlRoomIds: "CONTROL_ROOM_IDS",
  controlRoomAdmins: "CONTROL_ROOM_ADMINS",
  controlRoomMinPlWrite: "CONTROL_ROOM_MIN_PL_WRITE",
  controlRoomMinPlDestructive: "CONTROL_ROOM_MIN_PL_DESTRUCTIVE",
  metricsPrometheusEnabled: "METRICS_PROMETHEUS_ENABLED",
  healthStallThresholdMs: "HEALTH_STALL_THRESHOLD_MS",
} as const;

/** Default `/health` stall threshold (I.1). */
export const DEFAULT_HEALTH_STALL_THRESHOLD_MS = 60_000;

type Env = Record<string, string | undefined>;

function envBool(env: Env, key: string, fallback: boolean): boolean {
  const raw = env[key];
  if (raw === undefined) return fallback;
  const v = raw.trim().toLowerCase();
  if (v === "") return fallback;
  if (["1", "true", "yes", "on"].includes(v)) return true;
  if (["0", "false", "no", "off"].includes(v)) return false;
  return fallback;
}

function envInt(env: Env, key: string, fallback: number): number {
  const raw = env[key];
  if (raw === undefined) return fallback;
  const n = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(n) ? n : fallback;
}

function envList(env: Env, key: string): string[] {
  const raw = env[key];
  if (raw === undefined) return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/**
 * Build the M6 operator config from the environment, falling back to the
 * fail-closed defaults (no control rooms, no admins) for any unset/invalid value.
 * Pure: `env` is injected so tests need no real process env. Prometheus defaults
 * ON in production (I.6 Tier-2), overridable via `METRICS_PROMETHEUS_ENABLED`.
 */
export function loadOperatorConfigFromEnv(
  env: Env = process.env as Env,
): OperatorConfig {
  const d = DEFAULT_CONTROL_ROOM_AUTHZ;
  const authz: ControlRoomAuthz = {
    controlRoomIds: envList(env, OPERATOR_ENV.controlRoomIds),
    admins: envList(env, OPERATOR_ENV.controlRoomAdmins),
    minPlWrite: envInt(env, OPERATOR_ENV.controlRoomMinPlWrite, d.minPlWrite),
    minPlDestructive: envInt(
      env,
      OPERATOR_ENV.controlRoomMinPlDestructive,
      d.minPlDestructive,
    ),
  };
  return {
    authz,
    metricsPrometheusEnabled: envBool(
      env,
      OPERATOR_ENV.metricsPrometheusEnabled,
      true,
    ),
    healthStallThresholdMs: envInt(
      env,
      OPERATOR_ENV.healthStallThresholdMs,
      DEFAULT_HEALTH_STALL_THRESHOLD_MS,
    ),
  };
}
