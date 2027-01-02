/**
 * Hub Relay configuration (design02 Part H + Part T fail-closed startup).
 *
 * Hand-rolled (no zod), mirroring the bridges' env-config convention. Secrets
 * (access token) come from the environment; structured bindings come from a JSON
 * config file (the YAML in design02 Part H, JSON-encoded). `validateConfig`
 * encodes the **strict MVP** constraints as fatal, refuse-to-start errors:
 *   - exactly one hub room (Part H multi-portal safety);
 *   - `reply_to_only` routing, default target disabled (Part H);
 *   - media disabled (Part F);
 *   - no two portals from the same platform unless explicitly allowed (Part H);
 *   - every portal bound to a configured hub; any default target must be a
 *     configured portal.
 */
import type { Platform } from "@matrix-china-im/core";
import {
  DEFAULT_ATTRIBUTION_FORMAT,
  RELAY,
  type PortalBinding,
  type RelayMode,
  type RoutingMode,
} from "./types.js";

/** The platforms the three bridges mirror (core `Platform`). */
export const VALID_PLATFORMS: readonly Platform[] = [
  "wechat_personal",
  "wecom",
  "dingtalk",
];

export interface RoutingConfig {
  /** MVP: always `reply_to_only`. */
  mode: RoutingMode;
  /** Disabled by default (`null`); an explicit opt-in fallback target. */
  defaultTarget: string | null;
  /** Reject unroutable messages with a visible hub notice (never guess). */
  rejectUnroutable: boolean;
}

export interface RelayConfig {
  homeserverUrl: string;
  /** SECRET: Client-Server access token for the relay bot. */
  accessToken: string;
  botMxid: string;
  hubRoomIds: string[];
  mode: RelayMode;
  portals: PortalBinding[];
  discovery: "manual" | "auto_invite";
  attributionFormat: string;
  routing: RoutingConfig;
  allowMultiplePortalsPerPlatform: boolean;
  allowedHubSenders: string[];
  allowBots: boolean;
  /** MVP: forced false (Part F). */
  mediaEnabled: boolean;
  /** GATED (M2): hub→portal send. Default false until the Part P spike passes. */
  outboundEnabled: boolean;
  dbPath: string;
  /** PID-file bridge name (single-instance lock). */
  instanceLock: string;
  healthPort: number;
  syncTimeoutMs: number;
  /** Bounded initial-sync timeline limit (design02 Part J / P #10). */
  initialSyncTimelineLimit: number;
  /** TTL for the `seen_events` dedup table. */
  seenEventsTtlMs: number;
}

export type ConfigResult =
  | { ok: true; config: RelayConfig }
  | { ok: false; errors: string[] };

const DAY_MS = 24 * 60 * 60 * 1000;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function str(v: unknown): string | null {
  return typeof v === "string" && v.trim() !== "" ? v : null;
}

function bool(v: unknown, dflt: boolean): boolean {
  return typeof v === "boolean" ? v : dflt;
}

function int(v: unknown, dflt: number): number {
  if (typeof v === "number" && Number.isFinite(v)) return Math.trunc(v);
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number.parseInt(v, 10);
    if (Number.isFinite(n)) return n;
  }
  return dflt;
}

function strArray(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.filter((x): x is string => typeof x === "string" && x.trim() !== "");
}

function envList(env: Record<string, string | undefined>, key: string): string[] | null {
  const raw = env[key];
  if (raw === undefined || raw.trim() === "") return null;
  return raw.split(",").map((s) => s.trim()).filter((s) => s !== "");
}

/** Parse the `portals[]` array; malformed entries are dropped (validation catches gaps). */
function parsePortals(raw: unknown): PortalBinding[] {
  if (!Array.isArray(raw)) return [];
  const out: PortalBinding[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const portalRoomId = str(item.portal_room_id);
    const hubRoomId = str(item.hub_room_id);
    const platform = str(item.platform);
    if (!portalRoomId || !hubRoomId || !platform) continue;
    if (!VALID_PLATFORMS.includes(platform as Platform)) continue;
    const binding: PortalBinding = {
      portalRoomId,
      platform: platform as Platform,
      hubRoomId,
    };
    const rc = str(item.remote_conversation_id);
    if (rc !== null) binding.remoteConversationId = rc; // exactOptionalPropertyTypes
    out.push(binding);
  }
  return out;
}

/**
 * Assemble a {@link RelayConfig} from a parsed JSON config object plus env
 * overrides. Best-effort: it never throws; {@link validateConfig} reports problems.
 */
export function buildConfig(
  raw: unknown,
  env: Record<string, string | undefined>,
): RelayConfig {
  const r = isRecord(raw) ? raw : {};
  const routingRaw = isRecord(r.routing) ? r.routing : {};
  const mediaRaw = isRecord(r.media) ? r.media : {};

  const homeserverUrl =
    str(env.HUB_RELAY_HS_URL) ?? str(r.homeserver_url) ?? "";
  const accessToken =
    str(env.HUB_RELAY_ACCESS_TOKEN) ?? str(r.access_token) ?? "";
  const botMxid = str(env.HUB_RELAY_BOT_MXID) ?? str(r.bot_mxid) ?? "";
  const hubRoomIds =
    envList(env, "HUB_RELAY_HUB_ROOM_IDS") ?? strArray(r.hub_room_ids);

  const defaultTarget =
    routingRaw.default_target === null || routingRaw.default_target === undefined
      ? null
      : str(routingRaw.default_target);

  return {
    homeserverUrl,
    accessToken,
    botMxid,
    hubRoomIds,
    mode: (str(r.mode) as RelayMode) ?? "bidirectional",
    portals: parsePortals(r.portals),
    discovery: r.discovery === "auto_invite" ? "auto_invite" : "manual",
    attributionFormat: str(r.attribution_format) ?? DEFAULT_ATTRIBUTION_FORMAT,
    routing: {
      mode: (str(routingRaw.mode) as RoutingMode) ?? "reply_to_only",
      defaultTarget,
      rejectUnroutable: bool(routingRaw.reject_unroutable, true),
    },
    allowMultiplePortalsPerPlatform: bool(r.allow_multiple_portals_per_platform, false),
    allowedHubSenders: strArray(r.allowed_hub_senders),
    allowBots: bool(r.allow_bots, false),
    mediaEnabled: bool(mediaRaw.enabled ?? r.media_enabled, false),
    outboundEnabled:
      env.HUB_RELAY_OUTBOUND_ENABLED !== undefined
        ? env.HUB_RELAY_OUTBOUND_ENABLED === "true" || env.HUB_RELAY_OUTBOUND_ENABLED === "1"
        : bool(r.outbound_enabled, false),
    dbPath: str(env.HUB_RELAY_DB_PATH) ?? str(r.db_path) ?? "hub-relay.db",
    instanceLock: str(r.instance_lock) ?? RELAY.pidName,
    healthPort: int(env.HUB_RELAY_HEALTH_PORT ?? r.health_port, 9010),
    syncTimeoutMs: int(r.sync_timeout_ms, 30_000),
    initialSyncTimelineLimit: int(r.initial_sync_timeline_limit, 50),
    seenEventsTtlMs: int(r.seen_events_ttl_ms, DAY_MS),
  };
}

/**
 * Fatal, refuse-to-start validation (design02 Part H strict MVP + Part T
 * fail-closed). Returns a list of human-readable errors; empty == valid.
 */
export function validateConfig(cfg: RelayConfig): string[] {
  const errors: string[] = [];

  if (cfg.homeserverUrl === "") errors.push("homeserver_url is required");
  if (cfg.accessToken === "") errors.push("access_token is required (secret; set HUB_RELAY_ACCESS_TOKEN)");
  if (!cfg.botMxid.startsWith("@") || !cfg.botMxid.includes(":")) {
    errors.push(`bot_mxid must be a valid MXID (@local:domain), got "${cfg.botMxid}"`);
  }

  // Exactly one hub in the MVP (Part H multi-portal safety / Part O).
  if (cfg.hubRoomIds.length === 0) errors.push("at least one hub_room_ids entry is required");
  if (cfg.hubRoomIds.length > 1) {
    errors.push(`MVP supports exactly one hub room; got ${cfg.hubRoomIds.length} (Part H)`);
  }

  if (cfg.portals.length === 0) errors.push("at least one portal binding is required");

  // Strict routing (Part H).
  if (cfg.routing.mode !== "reply_to_only") {
    errors.push(`MVP routing.mode must be "reply_to_only"; got "${cfg.routing.mode}" (Part H)`);
  }

  // Media disabled in the MVP (Part F).
  if (cfg.mediaEnabled) {
    errors.push("media is disabled in the MVP (Part F); set media.enabled=false until the spike proves MXC reuse");
  }

  // Every portal must bind to a configured hub.
  const hubs = new Set(cfg.hubRoomIds);
  for (const p of cfg.portals) {
    if (!hubs.has(p.hubRoomId)) {
      errors.push(`portal ${p.portalRoomId} binds to unknown hub ${p.hubRoomId}`);
    }
  }

  // No two portals from the same platform unless explicitly allowed (Part H).
  if (!cfg.allowMultiplePortalsPerPlatform) {
    const seen = new Map<Platform, string>();
    for (const p of cfg.portals) {
      const prev = seen.get(p.platform);
      if (prev !== undefined) {
        errors.push(
          `two portals share platform "${p.platform}" (${prev}, ${p.portalRoomId}); ` +
            `refusing to start unless allow_multiple_portals_per_platform=true (Part H)`,
        );
      } else {
        seen.set(p.platform, p.portalRoomId);
      }
    }
  }

  // A default target, if set, must be a configured portal room (Part H).
  if (cfg.routing.defaultTarget !== null) {
    const portalRooms = new Set(cfg.portals.map((p) => p.portalRoomId));
    if (!portalRooms.has(cfg.routing.defaultTarget)) {
      errors.push(`routing.default_target "${cfg.routing.defaultTarget}" is not a configured portal room`);
    }
  }

  if (cfg.healthPort < 1 || cfg.healthPort > 65_535) {
    errors.push(`health_port out of range: ${cfg.healthPort}`);
  }
  if (cfg.initialSyncTimelineLimit <= 0) {
    errors.push("initial_sync_timeline_limit must be > 0 (bounded initial sync)");
  }

  return errors;
}

/** Build + validate in one step. */
export function loadConfig(
  raw: unknown,
  env: Record<string, string | undefined>,
): ConfigResult {
  const config = buildConfig(raw, env);
  const errors = validateConfig(config);
  return errors.length === 0 ? { ok: true, config } : { ok: false, errors };
}
