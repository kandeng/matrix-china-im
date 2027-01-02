/**
 * Inbound normalization (pure).
 *
 * Turns a raw WeCom AI-bot callback payload into a core `InboundMessage`. The
 * WeCom-specific parse (`extractWecomContent`, sender/chat-type/chat-id
 * resolution, mention detection) is ported from openclaw-china
 * `extensions/wecom/src/bot.ts` (MIT, version 2026.3.9-1); see
 * /THIRD_PARTY_NOTICES.txt and /vendor/UPSTREAM.md.
 *
 * All *generic* semantics are delegated to @matrix-china-im/core per AMSS and
 * design.md Part F ("thin adapters"):
 *   - ID-3 group derivation -> `deriveIsGroup` (never trust a remote boolean;
 *     WeCom group-ness comes from `chattype === "group"`)
 *   - TS-2 timestamp        -> `resolveInboundTimestamp`
 *   - SANITIZE-*            -> `sanitizeRemoteString` (names only)
 *
 * Media bytes are NOT fetched here: `describeInboundMedia` (inbound-media.ts)
 * yields download descriptors and the adapter (Batch 4) performs the I/O. For
 * that reason `rawToInbound` populates `.text` with the *textual* portion only
 * (`resolveWecomText`), while `extractWecomContent` is kept verbatim as the
 * upstream full-content extractor (text + media placeholders) for logging and
 * fallback rendering.
 */
import {
  deriveIsGroup,
  resolveInboundTimestamp,
  sanitizeRemoteString,
  type InboundMessage,
} from "@matrix-china-im/core";
import type { WecomInboundMessage } from "./types.js";

/** Options for the pure normalizers (all injectable for deterministic tests). */
export interface InboundOptions {
  /** Local receive time in ms (AMSS TS-2 fallback + message-id fallback). */
  receivedAt?: number;
}

const NAME_MAX = 100; // SANITIZE-4 for display names.
const MENTION_RE = /@[^\s]+/;

/** Sanitize a remote-supplied display name (SANITIZE-1..7, prefix guard on). */
function sanitizeName(raw: string, fallback: string): string {
  return sanitizeRemoteString(raw, {
    maxLength: NAME_MAX,
    guardPrefix: true, // SANITIZE-6: defeat `[name]: ` spoofing (TEXT-4)
    htmlEscape: false,
    emptyFallback: fallback,
  });
}

/**
 * Verbatim port of upstream `extractWecomContent`: render the full content of a
 * message (text, voice recognition, mixed sub-items, and media/event/stream
 * placeholders) as a single string.
 */
export function extractWecomContent(msg: WecomInboundMessage): string {
  const msgtype = String(msg.msgtype ?? "").toLowerCase();
  if (msgtype === "text") {
    const content = msg.text?.content;
    return typeof content === "string" ? content : "";
  }
  if (msgtype === "voice") {
    const content = msg.voice?.content;
    return typeof content === "string" ? content : "[voice]";
  }
  if (msgtype === "mixed") {
    const items = msg.mixed?.msg_item;
    if (Array.isArray(items)) {
      return items
        .map((item) => {
          if (!item || typeof item !== "object") return "";
          const t = String(item.msgtype ?? "").toLowerCase();
          if (t === "text") return String(item.text?.content ?? "");
          if (t === "image") return `[image] ${String(item.image?.url ?? "").trim()}`.trim();
          return t ? `[${t}]` : "";
        })
        .filter((part) => Boolean(part && part.trim()))
        .join("\n");
    }
    return "[mixed]";
  }
  if (msgtype === "image") {
    const url = String(msg.image?.url ?? "").trim();
    return url ? `[image] ${url}` : "[image]";
  }
  if (msgtype === "file") {
    const url = String(msg.file?.url ?? "").trim();
    return url ? `[file] ${url}` : "[file]";
  }
  if (msgtype === "event") {
    const eventtype = String(msg.event?.eventtype ?? "").trim();
    return eventtype ? `[event] ${eventtype}` : "[event]";
  }
  if (msgtype === "stream") {
    const id = String(msg.stream?.id ?? "").trim();
    return id ? `[stream_refresh] ${id}` : "[stream_refresh]";
  }
  return msgtype ? `[${msgtype}]` : "";
}

/**
 * Resolve only the *textual* portion of a message (text body, voice
 * recognition, or the text sub-items of a mixed message). Media sub-items are
 * handled separately by `describeInboundMedia`, so they are excluded here to
 * avoid `[image] <url>` placeholders leaking into `InboundMessage.text`.
 */
export function resolveWecomText(msg: WecomInboundMessage): string {
  const msgtype = String(msg.msgtype ?? "").toLowerCase();
  if (msgtype === "text") {
    return typeof msg.text?.content === "string" ? msg.text.content.trim() : "";
  }
  if (msgtype === "voice") {
    return typeof msg.voice?.content === "string" ? msg.voice.content.trim() : "";
  }
  if (msgtype === "mixed") {
    const items = msg.mixed?.msg_item;
    if (!Array.isArray(items)) return "";
    return items
      .map((item) => {
        if (!item || typeof item !== "object") return "";
        if (String(item.msgtype ?? "").toLowerCase() !== "text") return "";
        return String(item.text?.content ?? "");
      })
      .filter((part) => Boolean(part && part.trim()))
      .join("\n")
      .trim();
  }
  return "";
}

/** Resolve the sender id (WeCom populates `from.userid`); "unknown" fallback. */
export function resolveSenderId(msg: WecomInboundMessage): string {
  const userid = msg.from?.userid?.trim();
  return userid || "unknown";
}

/** Resolve the chat type from `chattype` (AMSS ID-3). */
export function resolveChatType(msg: WecomInboundMessage): "direct" | "group" {
  return String(msg.chattype ?? "").toLowerCase() === "group" ? "group" : "direct";
}

/**
 * Resolve the conversation id: the group `chatid` for group chats, else the
 * sender id for 1:1 chats.
 */
export function resolveChatId(
  msg: WecomInboundMessage,
  senderId: string,
  chatType: "direct" | "group",
): string {
  if (chatType === "group") {
    return String(msg.chatid ?? "").trim() || "unknown";
  }
  return senderId;
}

/**
 * Whether the bot was @-mentioned. Event callbacks are always admitted
 * (not mention-based); text/mixed messages are scanned for an `@token`.
 */
export function resolveMentionedBot(msg: WecomInboundMessage): boolean {
  const msgtype = String(msg.msgtype ?? "").toLowerCase();
  if (msgtype === "event") return true;
  if (msgtype === "text") {
    return MENTION_RE.test(String(msg.text?.content ?? ""));
  }
  if (msgtype === "mixed") {
    const items = msg.mixed?.msg_item;
    if (!Array.isArray(items)) return false;
    return items.some((item) => {
      if (!item || typeof item !== "object") return false;
      if (String(item.msgtype ?? "").toLowerCase() !== "text") return false;
      return MENTION_RE.test(String(item.text?.content ?? ""));
    });
  }
  return false;
}

/** Derive a human conversation name: sender name, else the conversation id. */
function resolveConversationName(
  msg: WecomInboundMessage,
  conversationId: string,
): string {
  const source = msg.from?.name ?? conversationId;
  return sanitizeName(source, conversationId);
}

/**
 * Normalize a raw WeCom payload into a core `InboundMessage`.
 *
 * `media` is intentionally left unset: inbound attachments require an async
 * download + AES decrypt (see `describeInboundMedia` + the Batch 4 adapter).
 */
export function rawToInbound(
  raw: WecomInboundMessage,
  opts: InboundOptions = {},
): InboundMessage {
  const receivedAt = opts.receivedAt ?? Date.now();
  const senderId = resolveSenderId(raw);
  const chatType = resolveChatType(raw);
  const conversationId = resolveChatId(raw, senderId, chatType);
  const isGroup = deriveIsGroup("wecom", conversationId, raw.chattype);
  const messageId =
    (typeof raw.msgid === "string" && raw.msgid.trim()) ||
    `${conversationId}_${receivedAt}`;

  const msg: InboundMessage = {
    platform: "wecom",
    remoteConversationId: conversationId,
    conversationName: resolveConversationName(raw, conversationId),
    isGroup,
    remoteSenderId: senderId,
    senderName: sanitizeName(raw.from?.name ?? senderId, senderId),
    remoteMessageId: messageId,
    timestamp: resolveInboundTimestamp(raw.create_time, receivedAt),
  };
  const text = resolveWecomText(raw);
  if (text.length > 0) msg.text = text;
  return msg;
}
