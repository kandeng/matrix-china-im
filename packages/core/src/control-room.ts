/**
 * Control-room command surface (design.md Part G.3 / M6). Pure logic: parses
 * `!`-prefixed operator commands and renders feedback as `m.notice` events
 * (NOTICE-1 — never an actionable `m.text`, so no bot↔bot loop). The runtime
 * layer (M5/M6) wires these to the store, adapter, and `/health`.
 */
import type { HealthReport } from "./health.js";
import type { PortalRow } from "./store.js";

export const CONTROL_PREFIX = "!";

export type ControlCommandName =
  | "status"
  | "list-portals"
  | "retry-failed"
  | "login"
  | "help";

export interface ParsedCommand {
  name: ControlCommandName;
  args: string[];
  raw: string;
}

/** `m.notice` feedback event (NOTICE-1). */
export interface NoticeEvent {
  msgtype: "m.notice";
  body: string;
}

const VERB_COMMANDS: Record<string, ControlCommandName> = {
  status: "status",
  "list-portals": "list-portals",
  "retry-failed": "retry-failed",
  help: "help",
};

const LOGIN_PLATFORMS = new Set(["wechat", "wecom", "dingtalk"]);

/**
 * Parse a control-room message body. Returns null when it is not a recognized
 * command. Supports `!<verb> [args…]` and the platform-login form
 * `!<platform> login` (e.g. `!wechat login`).
 */
export function parseControlCommand(body: string): ParsedCommand | null {
  const trimmed = body.trim();
  if (!trimmed.startsWith(CONTROL_PREFIX)) return null;
  const tokens = trimmed.slice(CONTROL_PREFIX.length).trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return null;
  const raw = trimmed;

  const verb = VERB_COMMANDS[tokens[0]];
  if (verb) return { name: verb, args: tokens.slice(1), raw };

  if (tokens.length >= 2 && tokens[1] === "login" && LOGIN_PLATFORMS.has(tokens[0])) {
    return { name: "login", args: [tokens[0], ...tokens.slice(2)], raw };
  }

  return null;
}

function notice(body: string): NoticeEvent {
  return { msgtype: "m.notice", body };
}

export function renderHelpNotice(): NoticeEvent {
  return notice(
    [
      "Available commands:",
      "  !status            adapter/Synapse health",
      "  !list-portals      mapped portal rooms",
      "  !retry-failed      re-queue failed outbox entries",
      "  !<platform> login  start QR/login flow (wechat|wecom|dingtalk)",
      "  !help              this message",
    ].join("\n"),
  );
}

export function renderStatusNotice(h: HealthReport): NoticeEvent {
  const lines = [
    `status: ${h.status} (http ${h.httpStatus})`,
    `synapse: ${h.synapse}  ffmpeg: ${h.ffmpeg}`,
  ];
  for (const [platform, a] of Object.entries(h.adapters)) {
    lines.push(
      `  ${platform}: ${a.status} connected=${a.connected} accounts=${a.accounts}` +
        (a.lastEventAt != null ? ` lastEventAt=${a.lastEventAt}` : "") +
        (a.lastError != null ? ` lastError=${a.lastError}` : ""),
    );
  }
  return notice(lines.join("\n"));
}

export function renderPortalsNotice(portals: PortalRow[]): NoticeEvent {
  if (portals.length === 0) return notice("No portals mapped yet.");
  const lines = [`Portals (${portals.length}):`];
  for (const p of portals) {
    lines.push(`  ${p.platform} ${p.remoteConversationId} -> ${p.matrixRoomId}`);
  }
  return notice(lines.join("\n"));
}

export function renderRetryFailedNotice(requeued: number): NoticeEvent {
  return notice(`Re-queued ${requeued} failed outbox entr${requeued === 1 ? "y" : "ies"}.`);
}

export function renderLoginNotice(
  platform: string,
  expiresInSeconds?: number,
): NoticeEvent {
  const hint = expiresInSeconds != null ? ` (QR expires in ~${expiresInSeconds}s)` : "";
  return notice(`Starting ${platform} login flow${hint}.`);
}

/// ---------------------------------------------------------------------------
/// I.11 control-room authorization (two-layer: power-level + MXID allowlist).
/// ---------------------------------------------------------------------------

/**
 * The privilege tier of a command (I.11). Read/diagnostic and state-changing
 * commands both require PL ≥ `minPlWrite`; destructive commands (an extension
 * point, NOT built in M6) would require PL ≥ `minPlDestructive`.
 */
export type CommandTier = "read" | "write" | "destructive";

/** The M6 command set is read/write only — no destructive commands are built. */
export function commandTier(cmd: ParsedCommand): CommandTier {
  switch (cmd.name) {
    case "status":
    case "list-portals":
    case "help":
      return "read";
    case "retry-failed":
    case "login":
      return "write";
  }
}

/**
 * Control-room authz config (I.11 / M.6 env knobs). Commands are honored ONLY in
 * `controlRoomIds`, ONLY from senders on the `admins` MXID allowlist, and ONLY at
 * or above the tier's power-level minimum.
 */
export interface ControlRoomAuthz {
  /** Room ids where commands are honored (never portal rooms). */
  controlRoomIds: readonly string[];
  /** Operator MXID allowlist (`control_room_admins`). */
  admins: readonly string[];
  /** PL minimum for read/write commands (`control_room_min_pl_write`, default 50). */
  minPlWrite: number;
  /** PL minimum for destructive commands (`control_room_min_pl_destructive`, default 100). */
  minPlDestructive: number;
}

/** Default authz posture: no control rooms, no admins (fail-closed). */
export const DEFAULT_CONTROL_ROOM_AUTHZ: ControlRoomAuthz = {
  controlRoomIds: [],
  admins: [],
  minPlWrite: 50,
  minPlDestructive: 100,
};

/** The room/sender context a command arrived in (for the authz decision). */
export interface ControlCommandContext {
  roomId: string;
  sender: string;
  /** The sender's power level in `roomId` (0 when unset). */
  senderPl: number;
}

/** Why a command was refused (I.11 reject+log+alert). */
export type AuthzDenyReason = "not_control_room" | "insufficient_pl" | "not_allowlisted";

export type AuthzDecision =
  | { allow: true }
  | { allow: false; reason: AuthzDenyReason };

/** The power level a tier requires under `authz`. */
export function requiredPlFor(tier: CommandTier, authz: ControlRoomAuthz): number {
  return tier === "destructive" ? authz.minPlDestructive : authz.minPlWrite;
}

/**
 * I.11 two-layer authz. Checks, in order: (1) the room is a configured control
 * room; (2) the sender meets the command tier's power-level minimum; (3) the
 * sender is on the MXID allowlist. Every layer must pass.
 */
export function authorizeControlCommand(
  ctx: ControlCommandContext,
  cmd: ParsedCommand,
  authz: ControlRoomAuthz,
): AuthzDecision {
  if (!authz.controlRoomIds.includes(ctx.roomId)) {
    return { allow: false, reason: "not_control_room" };
  }
  const required = requiredPlFor(commandTier(cmd), authz);
  if (ctx.senderPl < required) {
    return { allow: false, reason: "insufficient_pl" };
  }
  if (!authz.admins.includes(ctx.sender)) {
    return { allow: false, reason: "not_allowlisted" };
  }
  return { allow: true };
}

/**
 * The security `m.notice` posted on an unauthorized attempt (I.11: reject + log +
 * alert, never silently ignore). Deliberately echoes only the command VERB — no
 * args (which may carry MXIDs/paths) and no secrets (I.3).
 */
export function renderUnauthorizedNotice(
  cmd: ParsedCommand,
  reason: AuthzDenyReason,
): NoticeEvent {
  const why =
    reason === "not_control_room"
      ? "this room is not a control room"
      : reason === "insufficient_pl"
        ? "insufficient power level"
        : "sender is not an authorized operator";
  return notice(
    `Unauthorized control command rejected: !${cmd.name} (${why}). This attempt was logged.`,
  );
}

export interface ControlRoomDeps {
  /** I.11 authz config; commands outside it are rejected. */
  authz: ControlRoomAuthz;
  getHealth(): HealthReport;
  listPortals(): PortalRow[];
  /** Re-queue failed outbox entries; returns how many were re-queued. */
  retryFailed(): number;
  /**
   * Optional login handler (M6 Batch B wires the real per-platform port). When
   * absent, `!<platform> login` falls back to {@link renderLoginNotice}.
   */
  login?(platform: string): NoticeEvent;
  /**
   * Optional hook invoked on an unauthorized attempt (I.11 reject+log+alert): the
   * runtime uses it to log the sender MXID + command and bump the security metric.
   */
  onUnauthorized?(ctx: ControlCommandContext, cmd: ParsedCommand, reason: AuthzDenyReason): void;
}

/**
 * Dispatch a control-room body to a `m.notice` response, or null when the body is
 * not a command. Every command is gated by the I.11 two-layer authz: an
 * unauthorized attempt returns the security notice (and fires `onUnauthorized`),
 * never the command's output. Unknown commands get the help notice.
 */
export function handleControlCommand(
  body: string,
  ctx: ControlCommandContext,
  deps: ControlRoomDeps,
): NoticeEvent | null {
  const cmd = parseControlCommand(body);
  if (!cmd) return null;

  const decision = authorizeControlCommand(ctx, cmd, deps.authz);
  if (!decision.allow) {
    deps.onUnauthorized?.(ctx, cmd, decision.reason);
    return renderUnauthorizedNotice(cmd, decision.reason);
  }

  switch (cmd.name) {
    case "status":
      return renderStatusNotice(deps.getHealth());
    case "list-portals":
      return renderPortalsNotice(deps.listPortals());
    case "retry-failed":
      return renderRetryFailedNotice(deps.retryFailed());
    case "login": {
      const platform = cmd.args[0] ?? "unknown";
      return deps.login ? deps.login(platform) : renderLoginNotice(platform);
    }
    case "help":
      return renderHelpNotice();
  }
}
