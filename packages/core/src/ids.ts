/**
 * AMSS ID-* : deterministic identity / room derivation.
 */
import type { Platform } from "./types.js";

export const PLATFORM_PREFIX: Record<Platform, string> = {
  wechat_personal: "wx",
  wecom: "wc",
  dingtalk: "dt",
};

/** Localpart-safe deterministic slug: keep [a-z0-9._=-], everything else -> '_'. */
function slug(raw: string): string {
  const lowered = raw.toLowerCase();
  let out = "";
  for (const ch of lowered) {
    out += /[a-z0-9._=-]/.test(ch) ? ch : "_";
  }
  return out.length > 0 ? out : "_";
}

/** ID-1: deterministic ghost localpart from (platform, remoteUserId). */
export function ghostLocalpart(platform: Platform, remoteUserId: string): string {
  return `${PLATFORM_PREFIX[platform]}_${slug(remoteUserId)}`;
}

/** ID-1: deterministic ghost MXID in the bridge's reserved namespace. */
export function ghostMxid(
  platform: Platform,
  remoteUserId: string,
  homeserver: string,
): string {
  return `@${ghostLocalpart(platform, remoteUserId)}:${homeserver}`;
}

/** ID-2: deterministic portal room alias from (platform, remoteConversationId). */
export function portalAlias(
  platform: Platform,
  remoteConversationId: string,
  homeserver: string,
): string {
  return `#${PLATFORM_PREFIX[platform]}_${slug(remoteConversationId)}:${homeserver}`;
}

/** ID-3: per-platform group derivation (never trust a remote boolean). */
export function deriveIsGroup(
  platform: Platform,
  remoteConversationId: string,
  conversationType?: string,
): boolean {
  switch (platform) {
    case "dingtalk":
      return conversationType === "2"; // "1"=DM, "2"=group
    case "wechat_personal":
      return remoteConversationId.endsWith("@chatroom");
    case "wecom":
      return conversationType === "group";
  }
}
