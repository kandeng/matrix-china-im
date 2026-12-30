/**
 * DingTalk bridge configuration.
 *
 * Hand-rolled (no zod): the upstream Moltbot `DingtalkConfig` was a plugin-config
 * schema coupled to `@openclaw-china/shared` and the ChannelPlugin multi-account
 * machinery, which is an explicit NON-GOAL here (one bridge == one account). This
 * module keeps only the transport-relevant knobs and reads them from the process
 * environment (DESIGN.md I.3: secrets come from env, never committed).
 *
 * Group admission is expressed as a core `GroupMode` so the generic gate lives in
 * @matrix-china-im/core (AMSS GA-*), not in this adapter.
 */
import { homedir } from "node:os";
import { join } from "node:path";
import type { GroupMode } from "@matrix-china-im/core";

/** Direct-message admission policy. */
export type DmPolicy = "open" | "pairing" | "allowlist";
/** Group admission policy. */
export type GroupPolicy = "open" | "allowlist" | "disabled";
/** Bounded inbound-queue overflow policy (DESIGN.md D.2 back-pressure). */
export type OverflowPolicy = "drop_oldest" | "drop_newest" | "block";

/** Resolved DingTalk app credentials. */
export interface DingtalkCredentials {
  clientId: string;
  clientSecret: string;
}

/** Inbound media archive/retention policy. */
export interface InboundMediaConfig {
  dir: string;
  keepDays: number;
}

/** The complete DingTalk bridge configuration (single account). */
export interface DingtalkBridgeConfig {
  /** Master enable switch. */
  enabled: boolean;
  /** DingTalk app AppKey ("" when unset). */
  clientId: string;
  /** DingTalk app AppSecret ("" when unset). */
  clientSecret: string;
  dmPolicy: DmPolicy;
  groupPolicy: GroupPolicy;
  /** When true, group messages are admitted only if the bot is @-mentioned. */
  requireMention: boolean;
  /** DM allow-list of remote user ids (used when dmPolicy = "allowlist"). */
  allowFrom: string[];
  /** Group allow-list of conversation ids (used when groupPolicy = "allowlist"). */
  groupAllowFrom: string[];
  /** DingTalk single-message markdown cap (characters). */
  textChunkLimit: number;
  /** Enable outbound AI-Card streaming. */
  enableAICard: boolean;
  /** Media size cap in megabytes. */
  maxFileSizeMB: number;
  inboundMedia: InboundMediaConfig;
  /** Delegate keep-alive ping/pong to the dingtalk-stream SDK (DESIGN.md D.2). */
  keepAlive: boolean;
  /** Delegate auto-reconnect to the dingtalk-stream SDK (DESIGN.md D.2). */
  autoReconnect: boolean;
  /** Bounded inbound queue depth (DESIGN.md D.2 back-pressure). */
  inboundQueueMax: number;
  inboundOverflowPolicy: OverflowPolicy;
}

/** Default inbound media archive directory. */
export const DEFAULT_INBOUND_MEDIA_DIR = join(
  homedir(),
  ".matrix-china-im",
  "media",
  "dingtalk",
  "inbound",
);
/** Default inbound media retention (days). */
export const DEFAULT_INBOUND_MEDIA_KEEP_DAYS = 7;

/** Sensible defaults; credentials are empty and MUST come from env in production. */
export const DEFAULT_DINGTALK_BRIDGE_CONFIG: DingtalkBridgeConfig = {
  enabled: true,
  clientId: "",
  clientSecret: "",
  dmPolicy: "open",
  groupPolicy: "open",
  requireMention: true,
  allowFrom: [],
  groupAllowFrom: [],
  textChunkLimit: 4000,
  enableAICard: false,
  maxFileSizeMB: 100,
  inboundMedia: {
    dir: DEFAULT_INBOUND_MEDIA_DIR,
    keepDays: DEFAULT_INBOUND_MEDIA_KEEP_DAYS,
  },
  keepAlive: true,
  autoReconnect: true,
  inboundQueueMax: 1000,
  inboundOverflowPolicy: "drop_oldest",
};

/** Environment variable names (exported for tests and deploy/env templates). */
export const DINGTALK_ENV = {
  enabled: "DINGTALK_ENABLED",
  clientId: "DINGTALK_CLIENT_ID",
  clientSecret: "DINGTALK_CLIENT_SECRET",
  dmPolicy: "DINGTALK_DM_POLICY",
  groupPolicy: "DINGTALK_GROUP_POLICY",
  requireMention: "DINGTALK_REQUIRE_MENTION",
  allowFrom: "DINGTALK_ALLOW_FROM",
  groupAllowFrom: "DINGTALK_GROUP_ALLOW_FROM",
  textChunkLimit: "DINGTALK_TEXT_CHUNK_LIMIT",
  enableAICard: "DINGTALK_ENABLE_AI_CARD",
  maxFileSizeMB: "DINGTALK_MAX_FILE_SIZE_MB",
  inboundMediaDir: "DINGTALK_INBOUND_MEDIA_DIR",
  inboundMediaKeepDays: "DINGTALK_INBOUND_MEDIA_KEEP_DAYS",
  keepAlive: "DINGTALK_KEEP_ALIVE",
  autoReconnect: "DINGTALK_AUTO_RECONNECT",
  inboundQueueMax: "DINGTALK_INBOUND_QUEUE_MAX",
  inboundOverflowPolicy: "DINGTALK_INBOUND_OVERFLOW_POLICY",
} as const;

const DM_POLICIES: readonly DmPolicy[] = ["open", "pairing", "allowlist"];
const GROUP_POLICIES: readonly GroupPolicy[] = ["open", "allowlist", "disabled"];
const OVERFLOW_POLICIES: readonly OverflowPolicy[] = [
  "drop_oldest",
  "drop_newest",
  "block",
];

type Env = Record<string, string | undefined>;

function envString(env: Env, key: string, fallback: string): string {
  const raw = env[key];
  if (raw === undefined) return fallback;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : fallback;
}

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

function envEnum<T extends string>(
  env: Env,
  key: string,
  allowed: readonly T[],
  fallback: T,
): T {
  const raw = env[key];
  if (raw === undefined) return fallback;
  const v = raw.trim() as T;
  return allowed.includes(v) ? v : fallback;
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
 * Build the bridge config from the environment, falling back to defaults for any
 * unset/invalid value. Pure: `env` is injected so tests need no real process env.
 */
export function loadDingtalkConfigFromEnv(
  env: Env = process.env as Env,
): DingtalkBridgeConfig {
  const d = DEFAULT_DINGTALK_BRIDGE_CONFIG;
  const allowFrom = envList(env, DINGTALK_ENV.allowFrom);
  const groupAllowFrom = envList(env, DINGTALK_ENV.groupAllowFrom);
  return {
    enabled: envBool(env, DINGTALK_ENV.enabled, d.enabled),
    clientId: envString(env, DINGTALK_ENV.clientId, d.clientId),
    clientSecret: envString(env, DINGTALK_ENV.clientSecret, d.clientSecret),
    dmPolicy: envEnum(env, DINGTALK_ENV.dmPolicy, DM_POLICIES, d.dmPolicy),
    groupPolicy: envEnum(
      env,
      DINGTALK_ENV.groupPolicy,
      GROUP_POLICIES,
      d.groupPolicy,
    ),
    requireMention: envBool(env, DINGTALK_ENV.requireMention, d.requireMention),
    allowFrom: allowFrom.length > 0 ? allowFrom : [...d.allowFrom],
    groupAllowFrom:
      groupAllowFrom.length > 0 ? groupAllowFrom : [...d.groupAllowFrom],
    textChunkLimit: envInt(
      env,
      DINGTALK_ENV.textChunkLimit,
      d.textChunkLimit,
    ),
    enableAICard: envBool(env, DINGTALK_ENV.enableAICard, d.enableAICard),
    maxFileSizeMB: envInt(env, DINGTALK_ENV.maxFileSizeMB, d.maxFileSizeMB),
    inboundMedia: {
      dir: envString(env, DINGTALK_ENV.inboundMediaDir, d.inboundMedia.dir),
      keepDays: envInt(
        env,
        DINGTALK_ENV.inboundMediaKeepDays,
        d.inboundMedia.keepDays,
      ),
    },
    keepAlive: envBool(env, DINGTALK_ENV.keepAlive, d.keepAlive),
    autoReconnect: envBool(env, DINGTALK_ENV.autoReconnect, d.autoReconnect),
    inboundQueueMax: envInt(
      env,
      DINGTALK_ENV.inboundQueueMax,
      d.inboundQueueMax,
    ),
    inboundOverflowPolicy: envEnum(
      env,
      DINGTALK_ENV.inboundOverflowPolicy,
      OVERFLOW_POLICIES,
      d.inboundOverflowPolicy,
    ),
  };
}

/**
 * Resolve credentials, or undefined when either half is missing/blank. Mirrors the
 * upstream `resolveDingtalkCredentials` contract the transport relies on.
 */
export function resolveDingtalkCredentials(
  cfg: Pick<DingtalkBridgeConfig, "clientId" | "clientSecret">,
): DingtalkCredentials | undefined {
  const clientId = cfg.clientId?.trim() ?? "";
  const clientSecret = cfg.clientSecret?.trim() ?? "";
  if (clientId.length === 0 || clientSecret.length === 0) return undefined;
  return { clientId, clientSecret };
}

/** True when both credential halves are present. */
export function isConfigured(
  cfg: Pick<DingtalkBridgeConfig, "clientId" | "clientSecret">,
): boolean {
  return resolveDingtalkCredentials(cfg) !== undefined;
}

/** Map the bridge's requireMention flag onto the core group-admission mode. */
export function groupModeFromConfig(
  cfg: Pick<DingtalkBridgeConfig, "requireMention">,
): GroupMode {
  return cfg.requireMention ? "mention-only" : "all";
}

/** Hard media cap in bytes (feeds core MediaConfig.maxBytes / capabilities). */
export function maxMediaBytes(
  cfg: Pick<DingtalkBridgeConfig, "maxFileSizeMB">,
): number {
  return cfg.maxFileSizeMB * 1024 * 1024;
}
