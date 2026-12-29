/**
 * Control-room command surface (DESIGN.md Part G.3 / M6). Pure logic: parses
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

export interface ControlRoomDeps {
  getHealth(): HealthReport;
  listPortals(): PortalRow[];
  /** Re-queue failed outbox entries; returns how many were re-queued. */
  retryFailed(): number;
}

/**
 * Dispatch a control-room body to a `m.notice` response, or null when the body
 * is not a command. Unknown commands get the help notice.
 */
export function handleControlCommand(
  body: string,
  deps: ControlRoomDeps,
): NoticeEvent | null {
  const cmd = parseControlCommand(body);
  if (!cmd) return null;
  switch (cmd.name) {
    case "status":
      return renderStatusNotice(deps.getHealth());
    case "list-portals":
      return renderPortalsNotice(deps.listPortals());
    case "retry-failed":
      return renderRetryFailedNotice(deps.retryFailed());
    case "login":
      return renderLoginNotice(cmd.args[0] ?? "unknown");
    case "help":
      return renderHelpNotice();
  }
}
