/**
 * AMSS TEXT-3/TEXT-4 + DESIGN.md G.4: sender display-name resolution and outbound
 * prefixing. Specified as an algorithm both cores implement identically.
 */
import { sanitizeRemoteString } from "./sanitize.js";

export interface RoomMemberState {
  mxid: string;
  displayName: string | null;
}

export interface PrefixConfig {
  senderPrefix: boolean;
  platformLacksAttribution: boolean;
  maxLength: number;
}

/** MXID localpart: @dsh-movie-bot:dom -> dsh-movie-bot (G.4 step 3). */
export function localpart(mxid: string): string {
  const withoutAt = mxid.startsWith("@") ? mxid.slice(1) : mxid;
  const idx = withoutAt.indexOf(":");
  return idx >= 0 ? withoutAt.slice(0, idx) : withoutAt;
}

function cleanName(raw: string, maxLength: number): string {
  return sanitizeRemoteString(raw, { maxLength, guardPrefix: true, htmlEscape: false, emptyFallback: "" });
}

/**
 * G.4 resolution order:
 *   1. room m.room.member displayname  2. global profile displayname  3. MXID localpart
 * `profileDisplayName` is the injected step-2 result (null/undefined => unavailable).
 */
export function resolveSenderDisplayName(
  senderMxid: string,
  members: RoomMemberState[],
  profileDisplayName: string | null,
  maxLength: number,
): string {
  const member = members.find((m) => m.mxid === senderMxid);
  if (member) {
    const c = cleanName(member.displayName ?? "", maxLength);
    if (c.length > 0) return c;
  }
  if (profileDisplayName != null) {
    const c = cleanName(profileDisplayName, maxLength);
    if (c.length > 0) return c;
  }
  const lp = localpart(senderMxid);
  const c = cleanName(lp, maxLength);
  return c.length > 0 ? c : lp;
}

/** TEXT-4: `[displayName]: body` when prefixing applies; displayName is guard-sanitized (SANITIZE-6). */
export function formatOutbound(body: string, displayName: string, isGroup: boolean, cfg: PrefixConfig): string {
  if (cfg.senderPrefix && (isGroup || cfg.platformLacksAttribution)) {
    const safe = sanitizeRemoteString(displayName, {
      maxLength: cfg.maxLength,
      guardPrefix: true,
      htmlEscape: false,
      emptyFallback: "?",
    });
    return `[${safe}]: ${body}`;
  }
  return body;
}
