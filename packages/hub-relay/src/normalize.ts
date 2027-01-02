/**
 * Inbound normalization (design02 Part S — text-only MVP).
 *
 * Turns one **portal-room** Matrix event into either a relay-ready hub payload or
 * an ignore verdict. Pure + total: no I/O, no clock — the caller injects the room
 * member state, the profile display name, the bot-join time (freshness gate), and
 * the portal-event→hub-event resolver used to rewrite `m.in_reply_to`.
 *
 * Two-layer restriction (Part S/F):
 *  1. core {@link decideRelay} applies the shared AMSS consumer semantics
 *     (non-message / backfill / notice / msgtype / stale / empty);
 *  2. this module then **further** restricts to `m.text` only, because media is
 *     disabled in the MVP until the Part P spike proves MXC reuse (Part F). A
 *     media message that `decideRelay` would relay is ignored here with reason
 *     `media_disabled` and MUST be logged by the caller (never silently dropped).
 *
 * Missing reply references (Part H) are never turned into a broken relation: if a
 * portal `m.in_reply_to` cannot be mapped to a hub event, the relation is dropped
 * and an inline {@link quoteFallbackLine} is prepended instead.
 */
import type { Platform } from "@matrix-china-im/core";
import {
  buildInReplyTo,
  decideRelay,
  quoteFallbackLine,
  resolveSenderDisplayName,
  type InReplyTo,
  type RoomMemberState,
} from "@matrix-china-im/core";
import type { MatrixEvent } from "./types.js";

/** Human-facing platform label used in the `{platform}` attribution token. */
export const PLATFORM_LABEL: Record<Platform, string> = {
  wechat_personal: "WeChat",
  wecom: "WeCom",
  dingtalk: "DingTalk",
};

/** Default display-name cap for attribution (matches the bridges' prefix budget). */
export const DEFAULT_DISPLAY_NAME_MAX = 64;

/** The room/binding context a portal event is normalized against. */
export interface InboundContext {
  portalRoomId: string;
  platform: Platform;
  hubRoomId: string;
  remoteConversationId: string | null;
  /** Current portal-room member state (display-name resolution step 1). */
  members: RoomMemberState[];
  /** Bot's join `origin_server_ts` into the portal room (BACKFILL-4 freshness gate). */
  botJoinedAt?: number;
}

/** Injected dependencies + tunables for {@link normalizeInbound}. */
export interface NormalizeOptions {
  /** Attribution template (`{platform}`, `{name}`); defaults to `"{platform} / {name}"`. */
  attributionFormat?: string;
  displayNameMaxLength?: number;
  /** Profile display-name resolution (step 2); `null`/absent = unavailable. */
  profileDisplayName?: string | null;
  /**
   * Map a portal event id → the hub event id it was mirrored as (store bijection).
   * Absent / `null` result = the reference was never mirrored (Part H fallback).
   */
  resolvePortalEventToHub?: (portalEventId: string) => string | null;
  /** Optional quoted-body lookup for the inline fallback line (Part H). */
  resolveQuotedBody?: (portalEventId: string) => string | null;
}

/** A relay-ready inbound message. */
export interface NormalizedInbound {
  kind: "relay";
  portalEventId: string;
  portalRoomId: string;
  hubRoomId: string;
  platform: Platform;
  remoteConversationId: string | null;
  sender: string;
  senderDisplayName: string;
  attribution: string;
  /** The original body (unattributed, unquoted). */
  body: string;
  /** The body actually posted to the hub (may carry a fallback quote line). */
  hubBody: string;
  /** `"<attribution>: <hubBody>"` — the single-layer format from design02 Part K. */
  attributedBody: string;
  originServerTs: number;
  /** Resolved hub event id the message replies to, or `null`. */
  replyToHubEventId: string | null;
  /** The rewritten relation to stamp on the hub event, or `null`. */
  relatesTo: InReplyTo | null;
}

/** An ignored inbound event + the reason (Part S: always logged, never dropped). */
export interface IgnoredInbound {
  kind: "ignore";
  portalEventId: string;
  reason: string;
  /** True when the ignore is a media message suppressed by the MVP text-only gate. */
  mediaSuppressed?: boolean;
}

export type InboundNormalization = NormalizedInbound | IgnoredInbound;

/** Render the attribution string from a `{platform}`/`{name}` template. */
export function renderAttribution(
  format: string,
  platform: Platform,
  name: string,
): string {
  return format
    .replaceAll("{platform}", PLATFORM_LABEL[platform] ?? platform)
    .replaceAll("{name}", name);
}

/** Extract the `m.in_reply_to` event id from an event content, or `null`. */
export function extractInReplyToEventId(
  content: Record<string, unknown>,
): string | null {
  const relates = content["m.relates_to"];
  if (typeof relates !== "object" || relates === null) return null;
  const inReplyTo = (relates as Record<string, unknown>)["m.in_reply_to"];
  if (typeof inReplyTo !== "object" || inReplyTo === null) return null;
  const eventId = (inReplyTo as Record<string, unknown>).event_id;
  return typeof eventId === "string" && eventId !== "" ? eventId : null;
}

/**
 * Normalize one portal-room event. Pure + total (never throws). The caller MUST
 * log any `ignore` verdict (Part S — never silently drop real inbound traffic).
 */
export function normalizeInbound(
  event: MatrixEvent,
  ctx: InboundContext,
  opts: NormalizeOptions = {},
): InboundNormalization {
  const portalEventId = event.event_id;

  // Layer 1: shared AMSS consumer semantics.
  const decision = decideRelay(
    {
      type: event.type,
      content: event.content,
      origin_server_ts: event.origin_server_ts,
    },
    ctx.botJoinedAt !== undefined ? { botJoinedAt: ctx.botJoinedAt } : {},
  );
  if (decision !== "relay") {
    return { kind: "ignore", portalEventId, reason: decision };
  }

  // Layer 2: MVP text-only gate (Part S/F). `decideRelay` relays media too; here
  // we suppress it until the spike proves MXC reuse.
  const msgtype = event.content.msgtype;
  if (msgtype !== "m.text") {
    return {
      kind: "ignore",
      portalEventId,
      reason: "media_disabled",
      mediaSuppressed: true,
    };
  }

  const rawBody = event.content.body;
  const body = typeof rawBody === "string" ? rawBody : "";

  const senderDisplayName = resolveSenderDisplayName(
    event.sender,
    ctx.members,
    opts.profileDisplayName ?? null,
    opts.displayNameMaxLength ?? DEFAULT_DISPLAY_NAME_MAX,
  );
  const attribution = renderAttribution(
    opts.attributionFormat ?? "{platform} / {name}",
    ctx.platform,
    senderDisplayName,
  );

  // Rewrite m.in_reply_to portal event id -> hub event id (Part G/H).
  const replyPortalEventId = extractInReplyToEventId(event.content);
  let replyToHubEventId: string | null = null;
  let relatesTo: InReplyTo | null = null;
  let hubBody = body;

  if (replyPortalEventId !== null) {
    const hubEventId = opts.resolvePortalEventToHub
      ? opts.resolvePortalEventToHub(replyPortalEventId)
      : null;
    if (hubEventId !== null) {
      replyToHubEventId = hubEventId;
      relatesTo = buildInReplyTo(hubEventId);
    } else {
      // Missing reference (Part H): never a broken relation — inline fallback.
      const quoted = opts.resolveQuotedBody
        ? opts.resolveQuotedBody(replyPortalEventId)
        : null;
      hubBody = `${quoteFallbackLine(null, quoted)}\n${body}`;
    }
  }

  const attributedBody = `${attribution}: ${hubBody}`;

  return {
    kind: "relay",
    portalEventId,
    portalRoomId: ctx.portalRoomId,
    hubRoomId: ctx.hubRoomId,
    platform: ctx.platform,
    remoteConversationId: ctx.remoteConversationId,
    sender: event.sender,
    senderDisplayName,
    attribution,
    body,
    hubBody,
    attributedBody,
    originServerTs: event.origin_server_ts,
    replyToHubEventId,
    relatesTo,
  };
}
