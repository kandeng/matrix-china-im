/**
 * DingTalk wire types.
 *
 * Ported from openclaw-china `extensions/dingtalk/src/types.ts` (MIT, version
 * 2026.3.9-1); see /THIRD_PARTY_NOTICES.txt and /vendor/UPSTREAM.md. The Moltbot
 * `ChannelPlugin`-facing `ResolvedDingtalkAccount` and the zod-config re-exports
 * are dropped: this bridge uses the hand-rolled config in ./config.js and routes
 * all generic semantics through @matrix-china-im/core (DESIGN.md Part F "thin
 * adapters"). Field names on the wire types are preserved verbatim so recorded
 * fixtures from upstream stay valid.
 */

/**
 * A richText element. `type` selects which of the optional fields is populated:
 * text -> `text`, picture -> `downloadCode`/`pictureDownloadCode`, at -> `userId`.
 */
export interface RichTextElement {
  type: "text" | "picture" | "at";
  /** Text content (type = "text"). */
  text?: string;
  /** Media download code (type = "picture"). */
  downloadCode?: string;
  /** Alternate picture download code (type = "picture"). */
  pictureDownloadCode?: string;
  /** Mentioned user id (type = "at"). */
  userId?: string;
}

/**
 * Media message content, used by picture/video/audio/file/richText messages.
 */
export interface DingtalkMediaContent {
  /** Generic download code. */
  downloadCode?: string;
  /** Picture download code (alternate field). */
  pictureDownloadCode?: string;
  /** Video download code (alternate field). */
  videoDownloadCode?: string;
  /** Audio/video duration in seconds. */
  duration?: number;
  /** Speech-recognition text (audio messages). */
  recognition?: string;
  /** File name (file messages). */
  fileName?: string;
  /** File size in bytes (file messages). */
  fileSize?: number;
  /** Rich-text body (richText messages); may arrive as an array or a JSON string. */
  richText?: RichTextElement[] | string;
}

/**
 * The raw inbound message as delivered by the DingTalk Stream SDK callback.
 *
 * `content` may be either an already-parsed object or a JSON string, so consumers
 * MUST normalize it before reading media fields (see inbound-media.ts).
 */
export interface DingtalkRawMessage {
  /** Sender id (lowest-precedence fallback; see senderStaffId/UserId/Userid). */
  senderId: string;
  /** Stream message id (passed through from headers.messageId). */
  streamMessageId?: string;
  /** Sender staffId (present on some events; highest precedence). */
  senderStaffId?: string;
  /** Sender userId (present on some events). */
  senderUserId?: string;
  /** Sender userid (present on some events; note the lowercase 'i'). */
  senderUserid?: string;
  /** Sender display nickname. */
  senderNick: string;
  /** Conversation type: "1" = direct, "2" = group (AMSS ID-3 / core deriveIsGroup). */
  conversationType: "1" | "2";
  /** Conversation id. */
  conversationId: string;
  /** Message type: text, audio, image, file, picture, video, richText, ... */
  msgtype: string;
  /** Text message body. */
  text?: { content: string };
  /** Media/rich content; MAY be an object or a JSON string. */
  content?: string | DingtalkMediaContent;
  /** List of @-mentioned users. */
  atUsers?: Array<{ dingtalkId: string }>;
  /** Robot code (the app clientId). */
  robotCode?: string;
  /**
   * Server-side create time in ms since epoch (present on most robot payloads).
   * Feeds core `resolveInboundTimestamp` (AMSS TS-2); absent -> local receive time.
   */
  createAt?: number;
  /** Group conversation title (present on group messages). */
  conversationTitle?: string;
}

/**
 * The normalized internal message context (pure parse output; no side effects).
 */
export interface DingtalkMessageContext {
  /** Conversation id. */
  conversationId: string;
  /** Message id (streamMessageId, else a deterministic fallback). */
  messageId: string;
  /** Resolved sender id (staffId > userId > userid > senderId). */
  senderId: string;
  /** Sender nickname. */
  senderNick?: string;
  /** Chat type: direct = 1:1, group = multi-party. */
  chatType: "direct" | "group";
  /** Normalized text content. */
  content: string;
  /** Original message content type. */
  contentType: string;
  /** Whether the bot was @-mentioned. */
  mentionedBot: boolean;
  /** Robot code. */
  robotCode?: string;
}

/**
 * Result of an outbound send.
 */
export interface DingtalkSendResult {
  /** Message id returned by DingTalk. */
  messageId: string;
  /** Conversation the message was delivered to. */
  conversationId: string;
}
