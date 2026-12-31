/**
 * Portal / ghost provisioning (DESIGN.md Part E.2 + G.1 steps 4/5, AMSS ID-1/
 * ID-2/PORTAL-STATE-*). Pure logic: builds the create-room request and the
 * ghost-provisioning payloads with the fixed E.2 settings, and commits the
 * resulting bijections into a MappingStore (first-writer-wins, idempotent under
 * race). The runtime layer (M5) executes the network calls these describe.
 */
import type { Platform } from "./types.js";
import type { MappingStore, PortalRow, GhostRow } from "./store.js";
import { ghostMxid, ghostLocalpart } from "./ids.js";
import { sanitizeRemoteString } from "./sanitize.js";
import { platformLabel } from "./registration.js";

/** Display label used in room names (E.2 `WeChat · <name>`). */
const DISPLAY_LABEL: Record<Platform, string> = {
  wechat_personal: "WeChat",
  wecom: "WeCom",
  dingtalk: "DingTalk",
};

/** Neutral room name when `neutral_room_names` is on (Part J nuance 1). */
export const NEUTRAL_ROOM_NAME = "Matrix China Portal";

export interface PowerLevels {
  ban: number;
  kick: number;
  invite: number;
  redact: number;
  events_default: number;
  state_default: number;
  users_default: number;
  users: Record<string, number>;
}

export interface PortalConfig {
  homeserver: string;
  bridgeVersion: string;
  /** Opacity mode: platform null + neutral room name (PORTAL-STATE-2). */
  neutralRoomNames: boolean;
  /** Emit the `im.matrix_china.portal` state event (default on). */
  emitPortalState: boolean;
  asBotMxid: string;
  /** Ordered MXID → power-level map (DSH bot + human operators). */
  autoInviteUsers: Record<string, number>;
  historyVisibility: string;
  joinRules: string;
  guestAccess: string;
}

export const DEFAULT_PORTAL_CONFIG: PortalConfig = {
  homeserver: "localhost",
  bridgeVersion: "0.0.0",
  neutralRoomNames: false,
  emitPortalState: true,
  asBotMxid: "@matrix-china-wechat:localhost",
  autoInviteUsers: {},
  historyVisibility: "shared",
  joinRules: "invite",
  guestAccess: "forbidden",
};

export interface PortalStateContent {
  platform: string | null;
  remote_conversation_id: string;
  is_group: boolean;
  bridge_version: string;
}

export interface InitialStateEvent {
  type: string;
  state_key: string;
  content: unknown;
}

export interface CreateRoomRequest {
  preset: "private_chat";
  visibility: "private";
  name: string;
  topic: string;
  power_level_content_override: PowerLevels;
  initial_state: InitialStateEvent[];
  invite: string[];
  /**
   * Optional canonical alias localpart (M6/I.11 control room). When present the
   * homeserver registers `#<room_alias_name>:<domain>` for the new room; the
   * bridge reserves this alias namespace in its registration so Synapse pushes
   * control-room events to the appservice.
   */
  room_alias_name?: string;
}

export interface PortalParams {
  platform: Platform;
  remoteConversationId: string;
  conversationName: string;
  isGroup: boolean;
}

/** E.2 fixed power levels: AS bot 100 (creator), DSH bot + operators per map. */
export function buildPowerLevels(cfg: PortalConfig): PowerLevels {
  const users: Record<string, number> = { [cfg.asBotMxid]: 100 };
  for (const [mxid, pl] of Object.entries(cfg.autoInviteUsers)) {
    users[mxid] = pl;
  }
  return {
    ban: 50,
    kick: 50,
    invite: 50,
    redact: 50,
    events_default: 0,
    state_default: 50,
    users_default: 0,
    users,
  };
}

/** PORTAL-STATE-2: platform is null under `neutral_room_names`. */
export function buildPortalStateContent(
  params: PortalParams,
  cfg: PortalConfig,
): PortalStateContent {
  return {
    platform: cfg.neutralRoomNames ? null : platformLabel(params.platform),
    remote_conversation_id: params.remoteConversationId,
    is_group: params.isGroup,
    bridge_version: cfg.bridgeVersion,
  };
}

/** E.2 `m.room.name`: `<Label> · <sanitizedName>`, or neutral under opacity. */
export function buildRoomName(params: PortalParams, cfg: PortalConfig): string {
  if (cfg.neutralRoomNames) return NEUTRAL_ROOM_NAME;
  const safe = sanitizeRemoteString(params.conversationName, {
    maxLength: 100,
    guardPrefix: false,
    htmlEscape: false,
    emptyFallback: params.remoteConversationId,
  });
  return `${DISPLAY_LABEL[params.platform]} \u00b7 ${safe}`;
}

/** E.2 `m.room.topic`: `<platform> · <remoteConversationId>` (correlation). */
export function buildRoomTopic(params: PortalParams): string {
  return `${platformLabel(params.platform)} \u00b7 ${params.remoteConversationId}`;
}

/** Full create-room request with the fixed E.2 state (encryption NOT enabled). */
export function buildPortalCreationRequest(
  params: PortalParams,
  cfg: PortalConfig,
): CreateRoomRequest {
  const initial_state: InitialStateEvent[] = [
    {
      type: "m.room.history_visibility",
      state_key: "",
      content: { history_visibility: cfg.historyVisibility },
    },
    {
      type: "m.room.join_rules",
      state_key: "",
      content: { join_rule: cfg.joinRules },
    },
    {
      type: "m.room.guest_access",
      state_key: "",
      content: { guest_access: cfg.guestAccess },
    },
  ];
  if (cfg.emitPortalState) {
    initial_state.push({
      type: "im.matrix_china.portal",
      state_key: "",
      content: buildPortalStateContent(params, cfg),
    });
  }
  return {
    preset: "private_chat",
    visibility: "private",
    name: buildRoomName(params, cfg),
    topic: buildRoomTopic(params),
    power_level_content_override: buildPowerLevels(cfg),
    initial_state,
    invite: Object.keys(cfg.autoInviteUsers),
  };
}

/// ---------------------------------------------------------------------------
/// M6/I.11 control-room provisioning.
/// ---------------------------------------------------------------------------

/** Parameters for creating a bridge-owned control room (I.11). */
export interface ControlRoomParams {
  /** Canonical alias localpart (`matrix-china-<label>-control`). */
  aliasLocalpart: string;
  /** Operator MXIDs to invite (and grant the write power level). */
  admins: readonly string[];
  /** PL minimum for read/write commands (`control_room_min_pl_write`, default 50). */
  minPlWrite: number;
}

/**
 * I.11: build the create-room request for a bridge-owned control room. Invite-only
 * and private; the AS bot is the creator at PL 100; every configured admin is
 * invited and raised to at least `minPlWrite` so their commands clear the PL gate.
 * The canonical alias is registered so Synapse pushes control-room events to the
 * appservice (a `users`-only namespace would NOT deliver an operator's `!status`).
 */
export function buildControlRoomCreationRequest(
  params: ControlRoomParams,
  cfg: PortalConfig,
): CreateRoomRequest {
  const users: Record<string, number> = { [cfg.asBotMxid]: 100 };
  for (const admin of params.admins) {
    users[admin] = Math.max(params.minPlWrite, users[admin] ?? 0);
  }
  const powerLevels: PowerLevels = {
    ban: 50,
    kick: 50,
    invite: 50,
    redact: 50,
    events_default: 0,
    state_default: 50,
    users_default: 0,
    users,
  };
  const platform = platformFromAlias(params.aliasLocalpart);
  const label = platform ? DISPLAY_LABEL[platform] : "Bridge";
  return {
    preset: "private_chat",
    visibility: "private",
    name: `${label} Control Room`,
    topic: "matrix-china bridge operator control room",
    power_level_content_override: powerLevels,
    initial_state: [
      {
        type: "m.room.history_visibility",
        state_key: "",
        content: { history_visibility: cfg.historyVisibility },
      },
      {
        type: "m.room.join_rules",
        state_key: "",
        content: { join_rule: "invite" },
      },
      {
        type: "m.room.guest_access",
        state_key: "",
        content: { guest_access: "forbidden" },
      },
    ],
    invite: [...params.admins],
    room_alias_name: params.aliasLocalpart,
  };
}

/** Best-effort platform label recovery from a control-room alias localpart. */
function platformFromAlias(aliasLocalpart: string): Platform | undefined {
  for (const [platform, label] of Object.entries(DISPLAY_LABEL) as Array<[Platform, string]>) {
    if (aliasLocalpart === `matrix-china-${label.toLowerCase()}-control`) return platform;
  }
  return undefined;
}

export interface GhostProfile {
  displayName: string;
  avatarUrl?: string | null;
}

export interface GhostProvisioning {
  mxid: string;
  localpart: string;
  /** Hand-rolled fallback body (E.1): `m.login.application_service`. */
  register: { type: "m.login.application_service"; username: string };
  displayName: string;
  avatarUrl: string | null;
}

/** ID-1: deterministic ghost MXID + register/profile payloads. */
export function buildGhostProvisioning(
  platform: Platform,
  remoteUserId: string,
  homeserver: string,
  profile: GhostProfile,
): GhostProvisioning {
  const lp = ghostLocalpart(platform, remoteUserId);
  const displayName = sanitizeRemoteString(profile.displayName, {
    maxLength: 100,
    guardPrefix: false,
    htmlEscape: false,
    emptyFallback: lp, // SANITIZE-7
  });
  return {
    mxid: ghostMxid(platform, remoteUserId, homeserver),
    localpart: lp,
    register: { type: "m.login.application_service", username: lp },
    displayName,
    avatarUrl: profile.avatarUrl ?? null,
  };
}

export interface CommitPortalResult {
  row: PortalRow;
  /** True when THIS caller's room id won (first writer). */
  created: boolean;
}

/**
 * ID-2: commit the (platform, remoteConversationId) ↔ roomId bijection. The
 * store's upsert is first-writer-wins, so concurrent racers converge on one row.
 */
export function commitPortal(
  store: MappingStore,
  params: {
    platform: Platform;
    remoteConversationId: string;
    matrixRoomId: string;
    createdAt: number;
  },
): CommitPortalResult {
  const row = store.upsertPortal({
    platform: params.platform,
    remoteConversationId: params.remoteConversationId,
    matrixRoomId: params.matrixRoomId,
    createdAt: params.createdAt,
  });
  return { row, created: row.matrixRoomId === params.matrixRoomId };
}

export interface CommitGhostResult {
  row: GhostRow;
  created: boolean;
}

/** ID-1: commit the ghost bijection (keeps first matrix_user_id, refreshes profile). */
export function commitGhost(
  store: MappingStore,
  params: {
    platform: Platform;
    remoteUserId: string;
    matrixUserId: string;
    displayName: string;
    avatarUrl?: string | null;
    nowMs: number;
  },
): CommitGhostResult {
  const existing = store.getGhost(params.platform, params.remoteUserId);
  const row = store.upsertGhost({
    platform: params.platform,
    remoteUserId: params.remoteUserId,
    matrixUserId: params.matrixUserId,
    displayName: params.displayName,
    avatarUrl: params.avatarUrl ?? null,
    updatedAt: params.nowMs,
    lastSeenAt: params.nowMs,
  });
  return { row, created: existing == null };
}
