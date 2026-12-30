/**
 * WeCom bridge configuration.
 *
 * Hand-rolled (no zod): the upstream Moltbot `WecomConfig` was a plugin-config
 * schema coupled to `@openclaw-china/shared` and the ChannelPlugin multi-account
 * machinery, which is an explicit NON-GOAL here (one bridge == one account). This
 * module keeps only the transport-relevant knobs and reads them from the process
 * environment (DESIGN.md I.3: secrets come from env, never committed).
 *
 * WeCom supports two transports (DESIGN.md D.2): `ws` (WSClient long-connection,
 * outbound-connected) and `webhook` (public HTTP + AES signature verification).
 * Credentials differ per mode: ws needs botId+secret; webhook needs
 * token+encodingAESKey. Group admission is expressed as a core `GroupMode` so the
 * generic gate lives in @matrix-china-im/core (AMSS GA-*), not in this adapter.
 */
import { homedir } from "node:os";
import { join } from "node:path";
import type { GroupMode } from "@matrix-china-im/core";
import type {
  WecomDmPolicy,
  WecomGroupPolicy,
  WecomTransportMode,
  WecomWsImageReplyMode,
} from "./types.js";

/** Bounded inbound-queue overflow policy (DESIGN.md D.2 back-pressure). */
export type OverflowPolicy = "drop_oldest" | "drop_newest" | "block";

/** Resolved WeCom credentials for the active transport mode. */
export interface WecomCredentials {
  /** Active transport mode. */
  mode: WecomTransportMode;
  /** WS-mode AI-bot id. */
  botId: string;
  /** WS-mode AI-bot secret. */
  secret: string;
  /** Webhook-mode callback token. */
  token: string;
  /** Webhook-mode AES key (also the media-decrypt fallback). */
  encodingAESKey: string;
  /** Webhook-mode receive id (corpid/botid used to validate decrypted payloads). */
  receiveId: string;
  /** WS gateway URL. */
  wsUrl: string;
}

/** Inbound media archive/retention policy. */
export interface InboundMediaConfig {
  dir: string;
  keepDays: number;
}

/** The complete WeCom bridge configuration (single account). */
export interface WecomBridgeConfig {
  /** Master enable switch. */
  enabled: boolean;
  /** Transport mode: `ws` (default) or `webhook`. */
  mode: WecomTransportMode;
  /** WS-mode AI-bot id ("" when unset). */
  botId: string;
  /** WS-mode AI-bot secret ("" when unset). */
  secret: string;
  /** Webhook-mode callback token ("" when unset). */
  token: string;
  /** Webhook-mode AES key ("" when unset). */
  encodingAESKey: string;
  /** Webhook-mode receive id ("" when unset). */
  receiveId: string;
  /** WS gateway URL. */
  wsUrl: string;
  /** WS heartbeat interval (ms). */
  heartbeatIntervalMs: number;
  /** WS reconnect initial backoff (ms). */
  reconnectInitialDelayMs: number;
  /** WS reconnect max backoff (ms). */
  reconnectMaxDelayMs: number;
  /** Public base URL (webhook mode temp-media serving). */
  publicBaseUrl: string;
  /** Webhook route path (webhook mode). */
  webhookPath: string;
  /** WS image reply rendering mode. */
  wsImageReplyMode: WecomWsImageReplyMode;
  /** Optional welcome text on chat enter. */
  welcomeText: string;
  dmPolicy: WecomDmPolicy;
  groupPolicy: WecomGroupPolicy;
  /** When true, group messages are admitted only if the bot is @-mentioned. */
  requireMention: boolean;
  /** DM allow-list of remote user ids (used when dmPolicy = "allowlist"). */
  allowFrom: string[];
  /** Group allow-list of conversation ids (used when groupPolicy = "allowlist"). */
  groupAllowFrom: string[];
  /** WeCom single-message text cap (characters). */
  textChunkLimit: number;
  /** Media size cap in megabytes (native image cap = 10 MB). */
  maxFileSizeMB: number;
  inboundMedia: InboundMediaConfig;
  /** Bounded inbound queue depth (DESIGN.md D.2 back-pressure). */
  inboundQueueMax: number;
  inboundOverflowPolicy: OverflowPolicy;
}

/** Default WeCom WS gateway URL. */
export const DEFAULT_WECOM_WS_URL = "wss://openws.work.weixin.qq.com";
/** Default WS heartbeat interval (30 s). */
export const DEFAULT_WECOM_WS_HEARTBEAT_MS = 30_000;
/** Default WS reconnect initial backoff (1 s). */
export const DEFAULT_WECOM_WS_RECONNECT_INITIAL_MS = 1_000;
/** Default WS reconnect max backoff (30 s). */
export const DEFAULT_WECOM_WS_RECONNECT_MAX_MS = 30_000;
/** Default webhook route path. */
export const DEFAULT_WECOM_WEBHOOK_PATH = "/wecom";

/** Default inbound media archive directory. */
export const DEFAULT_INBOUND_MEDIA_DIR = join(
  homedir(),
  ".matrix-china-im",
  "media",
  "wecom",
  "inbound",
);
/** Default inbound media retention (days). */
export const DEFAULT_INBOUND_MEDIA_KEEP_DAYS = 7;

/** Sensible defaults; credentials are empty and MUST come from env in production. */
export const DEFAULT_WECOM_BRIDGE_CONFIG: WecomBridgeConfig = {
  enabled: true,
  mode: "ws",
  botId: "",
  secret: "",
  token: "",
  encodingAESKey: "",
  receiveId: "",
  wsUrl: DEFAULT_WECOM_WS_URL,
  heartbeatIntervalMs: DEFAULT_WECOM_WS_HEARTBEAT_MS,
  reconnectInitialDelayMs: DEFAULT_WECOM_WS_RECONNECT_INITIAL_MS,
  reconnectMaxDelayMs: DEFAULT_WECOM_WS_RECONNECT_MAX_MS,
  publicBaseUrl: "",
  webhookPath: DEFAULT_WECOM_WEBHOOK_PATH,
  wsImageReplyMode: "native",
  welcomeText: "",
  dmPolicy: "open",
  groupPolicy: "open",
  requireMention: true,
  allowFrom: [],
  groupAllowFrom: [],
  textChunkLimit: 2000,
  maxFileSizeMB: 10,
  inboundMedia: {
    dir: DEFAULT_INBOUND_MEDIA_DIR,
    keepDays: DEFAULT_INBOUND_MEDIA_KEEP_DAYS,
  },
  inboundQueueMax: 1000,
  inboundOverflowPolicy: "drop_oldest",
};

/** Environment variable names (exported for tests and deploy/env templates). */
export const WECOM_ENV = {
  enabled: "WECOM_ENABLED",
  mode: "WECOM_MODE",
  botId: "WECOM_BOT_ID",
  secret: "WECOM_SECRET",
  token: "WECOM_TOKEN",
  encodingAESKey: "WECOM_ENCODING_AES_KEY",
  receiveId: "WECOM_RECEIVE_ID",
  wsUrl: "WECOM_WS_URL",
  heartbeatIntervalMs: "WECOM_HEARTBEAT_INTERVAL_MS",
  reconnectInitialDelayMs: "WECOM_RECONNECT_INITIAL_DELAY_MS",
  reconnectMaxDelayMs: "WECOM_RECONNECT_MAX_DELAY_MS",
  publicBaseUrl: "WECOM_PUBLIC_BASE_URL",
  webhookPath: "WECOM_WEBHOOK_PATH",
  wsImageReplyMode: "WECOM_WS_IMAGE_REPLY_MODE",
  welcomeText: "WECOM_WELCOME_TEXT",
  dmPolicy: "WECOM_DM_POLICY",
  groupPolicy: "WECOM_GROUP_POLICY",
  requireMention: "WECOM_REQUIRE_MENTION",
  allowFrom: "WECOM_ALLOW_FROM",
  groupAllowFrom: "WECOM_GROUP_ALLOW_FROM",
  textChunkLimit: "WECOM_TEXT_CHUNK_LIMIT",
  maxFileSizeMB: "WECOM_MAX_FILE_SIZE_MB",
  inboundMediaDir: "WECOM_INBOUND_MEDIA_DIR",
  inboundMediaKeepDays: "WECOM_INBOUND_MEDIA_KEEP_DAYS",
  inboundQueueMax: "WECOM_INBOUND_QUEUE_MAX",
  inboundOverflowPolicy: "WECOM_INBOUND_OVERFLOW_POLICY",
} as const;

const DM_POLICIES: readonly WecomDmPolicy[] = [
  "open",
  "pairing",
  "allowlist",
  "disabled",
];
const GROUP_POLICIES: readonly WecomGroupPolicy[] = [
  "open",
  "allowlist",
  "disabled",
];
const OVERFLOW_POLICIES: readonly OverflowPolicy[] = [
  "drop_oldest",
  "drop_newest",
  "block",
];
const MODES: readonly WecomTransportMode[] = ["ws", "webhook"];
const WS_IMAGE_REPLY_MODES: readonly WecomWsImageReplyMode[] = [
  "native",
  "markdown-url",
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
export function loadWecomConfigFromEnv(
  env: Env = process.env as Env,
): WecomBridgeConfig {
  const d = DEFAULT_WECOM_BRIDGE_CONFIG;
  const allowFrom = envList(env, WECOM_ENV.allowFrom);
  const groupAllowFrom = envList(env, WECOM_ENV.groupAllowFrom);
  return {
    enabled: envBool(env, WECOM_ENV.enabled, d.enabled),
    mode: envEnum(env, WECOM_ENV.mode, MODES, d.mode),
    botId: envString(env, WECOM_ENV.botId, d.botId),
    secret: envString(env, WECOM_ENV.secret, d.secret),
    token: envString(env, WECOM_ENV.token, d.token),
    encodingAESKey: envString(env, WECOM_ENV.encodingAESKey, d.encodingAESKey),
    receiveId: envString(env, WECOM_ENV.receiveId, d.receiveId),
    wsUrl: envString(env, WECOM_ENV.wsUrl, d.wsUrl),
    heartbeatIntervalMs: envInt(
      env,
      WECOM_ENV.heartbeatIntervalMs,
      d.heartbeatIntervalMs,
    ),
    reconnectInitialDelayMs: envInt(
      env,
      WECOM_ENV.reconnectInitialDelayMs,
      d.reconnectInitialDelayMs,
    ),
    reconnectMaxDelayMs: envInt(
      env,
      WECOM_ENV.reconnectMaxDelayMs,
      d.reconnectMaxDelayMs,
    ),
    publicBaseUrl: envString(env, WECOM_ENV.publicBaseUrl, d.publicBaseUrl),
    webhookPath: envString(env, WECOM_ENV.webhookPath, d.webhookPath),
    wsImageReplyMode: envEnum(
      env,
      WECOM_ENV.wsImageReplyMode,
      WS_IMAGE_REPLY_MODES,
      d.wsImageReplyMode,
    ),
    welcomeText: envString(env, WECOM_ENV.welcomeText, d.welcomeText),
    dmPolicy: envEnum(env, WECOM_ENV.dmPolicy, DM_POLICIES, d.dmPolicy),
    groupPolicy: envEnum(
      env,
      WECOM_ENV.groupPolicy,
      GROUP_POLICIES,
      d.groupPolicy,
    ),
    requireMention: envBool(env, WECOM_ENV.requireMention, d.requireMention),
    allowFrom: allowFrom.length > 0 ? allowFrom : [...d.allowFrom],
    groupAllowFrom:
      groupAllowFrom.length > 0 ? groupAllowFrom : [...d.groupAllowFrom],
    textChunkLimit: envInt(env, WECOM_ENV.textChunkLimit, d.textChunkLimit),
    maxFileSizeMB: envInt(env, WECOM_ENV.maxFileSizeMB, d.maxFileSizeMB),
    inboundMedia: {
      dir: envString(env, WECOM_ENV.inboundMediaDir, d.inboundMedia.dir),
      keepDays: envInt(
        env,
        WECOM_ENV.inboundMediaKeepDays,
        d.inboundMedia.keepDays,
      ),
    },
    inboundQueueMax: envInt(
      env,
      WECOM_ENV.inboundQueueMax,
      d.inboundQueueMax,
    ),
    inboundOverflowPolicy: envEnum(
      env,
      WECOM_ENV.inboundOverflowPolicy,
      OVERFLOW_POLICIES,
      d.inboundOverflowPolicy,
    ),
  };
}

type CredentialFields = Pick<
  WecomBridgeConfig,
  | "mode"
  | "botId"
  | "secret"
  | "token"
  | "encodingAESKey"
  | "receiveId"
  | "wsUrl"
>;

/**
 * Resolve credentials for the active mode, or undefined when a required half is
 * missing/blank. ws requires botId+secret; webhook requires token+encodingAESKey.
 * Mirrors the upstream `configured` check the transport relies on.
 */
export function resolveWecomCredentials(
  cfg: CredentialFields,
): WecomCredentials | undefined {
  const mode = cfg.mode;
  const botId = cfg.botId?.trim() ?? "";
  const secret = cfg.secret?.trim() ?? "";
  const token = cfg.token?.trim() ?? "";
  const encodingAESKey = cfg.encodingAESKey?.trim() ?? "";
  const receiveId = cfg.receiveId?.trim() ?? "";
  const wsUrl = cfg.wsUrl?.trim() || DEFAULT_WECOM_WS_URL;

  if (mode === "ws") {
    if (botId.length === 0 || secret.length === 0) return undefined;
  } else {
    if (token.length === 0 || encodingAESKey.length === 0) return undefined;
  }
  return { mode, botId, secret, token, encodingAESKey, receiveId, wsUrl };
}

/** True when the credentials required by the active mode are present. */
export function isConfigured(cfg: CredentialFields): boolean {
  return resolveWecomCredentials(cfg) !== undefined;
}

/** Map the bridge's requireMention flag onto the core group-admission mode. */
export function groupModeFromConfig(
  cfg: Pick<WecomBridgeConfig, "requireMention">,
): GroupMode {
  return cfg.requireMention ? "mention-only" : "all";
}

/** Hard media cap in bytes (feeds core MediaConfig.maxBytes / capabilities). */
export function maxMediaBytes(
  cfg: Pick<WecomBridgeConfig, "maxFileSizeMB">,
): number {
  return cfg.maxFileSizeMB * 1024 * 1024;
}

/** Resolve the DM policy (default "open"). */
export function resolveDmPolicy(
  cfg: Pick<WecomBridgeConfig, "dmPolicy">,
): WecomDmPolicy {
  return cfg.dmPolicy;
}

/** Resolve the group policy (default "open"). */
export function resolveGroupPolicy(
  cfg: Pick<WecomBridgeConfig, "groupPolicy">,
): WecomGroupPolicy {
  return cfg.groupPolicy;
}

/** Resolve whether a group message must @-mention the bot (default true). */
export function resolveRequireMention(
  cfg: Pick<WecomBridgeConfig, "requireMention">,
): boolean {
  return cfg.requireMention;
}

/** Resolve the DM allow-list. */
export function resolveAllowFrom(
  cfg: Pick<WecomBridgeConfig, "allowFrom">,
): string[] {
  return cfg.allowFrom;
}

/** Resolve the group allow-list. */
export function resolveGroupAllowFrom(
  cfg: Pick<WecomBridgeConfig, "groupAllowFrom">,
): string[] {
  return cfg.groupAllowFrom;
}
