/**
 * Inbound normalization (pure).
 *
 * Turns a raw DingTalk Stream payload into a core `InboundMessage`. The
 * DingTalk-specific parse (sender precedence, chat type, message id, mentions,
 * audio recognition, richText text) is ported from openclaw-china
 * `extensions/dingtalk/src/bot-handler.ts` `parseDingtalkMessage` (MIT, version
 * 2026.3.9-1); see /THIRD_PARTY_NOTICES.txt and /vendor/UPSTREAM.md.
 *
 * All *generic* semantics are delegated to @matrix-china-im/core per AMSS and
 * design.md Part F ("thin adapters"):
 *   - ID-3 group derivation -> `deriveIsGroup` (never trust a remote boolean)
 *   - TS-2 timestamp        -> `resolveInboundTimestamp`
 *   - SANITIZE-*            -> `sanitizeRemoteString` (names/titles only)
 *
 * Media bytes are NOT fetched here: `describeInboundMedia` (inbound-media.ts)
 * yields download descriptors and the adapter (Batch 4) performs the I/O.
 */
import {
  deriveIsGroup,
  resolveInboundTimestamp,
  sanitizeRemoteString,
  type InboundMessage,
} from "@matrix-china-im/core";
import type { DingtalkMessageContext, DingtalkRawMessage } from "./types.js";
import { parseRichTextMessage, resolveAudioRecognition } from "./inbound-media.js";

/** Options for the pure normalizers (all injectable for deterministic tests). */
export interface InboundOptions {
  /** Local receive time in ms (AMSS TS-2 fallback + message-id fallback). */
  receivedAt?: number;
}

const NAME_MAX = 100; // SANITIZE-4 for display names / titles.

/** Sanitize a remote-supplied display name/title (SANITIZE-1..7, prefix guard on). */
function sanitizeName(raw: string, fallback: string): string {
  return sanitizeRemoteString(raw, {
    maxLength: NAME_MAX,
    guardPrefix: true, // SANITIZE-6: defeat `[name]: ` spoofing (TEXT-4)
    htmlEscape: false,
    emptyFallback: fallback,
  });
}

/**
 * Resolve the sender id by precedence: staffId > userId > userid > senderId.
 * DingTalk populates different fields on different event types.
 */
export function resolveSenderId(raw: DingtalkRawMessage): string {
  return (
    raw.senderStaffId ??
    raw.senderUserId ??
    raw.senderUserid ??
    raw.senderId
  );
}

/**
 * Whether the bot was @-mentioned. The DingTalk Stream SDK only pushes group
 * messages that @ the bot, so a non-empty `atUsers` is sufficient (no need to
 * match robotCode).
 */
export function resolveMentionedBot(raw: DingtalkRawMessage): boolean {
  return (raw.atUsers ?? []).length > 0;
}

/** Resolve the normalized text body for a message (text / audio / richText). */
function resolveText(raw: DingtalkRawMessage): string {
  if (raw.msgtype === "text" && raw.text?.content) {
    return raw.text.content.trim();
  }
  if (raw.msgtype === "audio") {
    return resolveAudioRecognition(raw) ?? "";
  }
  if (raw.msgtype === "richText") {
    const parsed = parseRichTextMessage(raw);
    return parsed ? parsed.textParts.join("\n").trim() : "";
  }
  return "";
}

/**
 * Parse a raw payload into the internal message context (pure). The message id
 * falls back to a deterministic `<conversationId>_<receivedAt>` when the Stream
 * SDK did not supply one, so ordering/dedup stay stable under an injected clock.
 */
export function parseDingtalkMessage(
  raw: DingtalkRawMessage,
  opts: InboundOptions = {},
): DingtalkMessageContext {
  const receivedAt = opts.receivedAt ?? Date.now();
  const chatType = raw.conversationType === "2" ? "group" : "direct";
  const messageId =
    raw.streamMessageId ?? `${raw.conversationId}_${receivedAt}`;
  const ctx: DingtalkMessageContext = {
    conversationId: raw.conversationId,
    messageId,
    senderId: resolveSenderId(raw),
    chatType,
    content: resolveText(raw),
    contentType: raw.msgtype,
    mentionedBot: resolveMentionedBot(raw),
  };
  if (raw.senderNick !== undefined) ctx.senderNick = raw.senderNick;
  if (raw.robotCode !== undefined) ctx.robotCode = raw.robotCode;
  return ctx;
}

/** Derive a human conversation name: group title, else the sender, else the id. */
function resolveConversationName(
  raw: DingtalkRawMessage,
  isGroup: boolean,
): string {
  const fallback = raw.conversationId;
  const source = isGroup
    ? (raw.conversationTitle ?? raw.senderNick ?? fallback)
    : (raw.senderNick ?? fallback);
  return sanitizeName(source, fallback);
}

/**
 * Normalize a raw DingTalk payload into a core `InboundMessage`.
 *
 * `media` is intentionally left unset: inbound attachments require an async
 * download (see `describeInboundMedia` + the Batch 4 adapter), and replies are
 * not a DingTalk capability (capabilities.replies = false), so
 * `replyToRemoteMessageId` is never populated.
 */
export function rawToInbound(
  raw: DingtalkRawMessage,
  opts: InboundOptions = {},
): InboundMessage {
  const receivedAt = opts.receivedAt ?? Date.now();
  const ctx = parseDingtalkMessage(raw, { receivedAt });
  const isGroup = deriveIsGroup("dingtalk", raw.conversationId, raw.conversationType);
  const senderId = ctx.senderId;

  const msg: InboundMessage = {
    platform: "dingtalk",
    remoteConversationId: raw.conversationId,
    conversationName: resolveConversationName(raw, isGroup),
    isGroup,
    remoteSenderId: senderId,
    senderName: sanitizeName(raw.senderNick ?? senderId, senderId),
    remoteMessageId: ctx.messageId,
    timestamp: resolveInboundTimestamp(raw.createAt, receivedAt),
  };
  if (ctx.content.length > 0) msg.text = ctx.content;
  return msg;
}
