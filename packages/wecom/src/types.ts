/**
 * WeCom wire types.
 *
 * Ported from openclaw-china `extensions/wecom/src/{types,ws-protocol}.ts`
 * (MIT, version 2026.3.9-1); see /THIRD_PARTY_NOTICES.txt and /vendor/UPSTREAM.md.
 * The Moltbot `ChannelPlugin`-facing `ResolvedWecomAccount` and the zod-config
 * re-exports are dropped: this bridge uses the hand-rolled config in ./config.js
 * and routes all generic semantics through @matrix-china-im/core (design.md Part F
 * "thin adapters"). Field names on the wire types are preserved verbatim so
 * recorded fixtures from upstream stay valid.
 */

/** Direct-message admission policy. */
export type WecomDmPolicy = "open" | "pairing" | "allowlist" | "disabled";
/** Group admission policy. */
export type WecomGroupPolicy = "open" | "allowlist" | "disabled";
/** Transport mode: `ws` = WSClient long-connection, `webhook` = public HTTP. */
export type WecomTransportMode = "webhook" | "ws";
/** How the WS gateway renders image replies. */
export type WecomWsImageReplyMode = "native" | "markdown-url";

/** WeCom chat type (AMSS ID-3: `"group"` = group, `"single"` = 1:1). */
export type WecomChatType = "single" | "group";

/** A media-bearing payload inside an inbound message (image/file/voice/video). */
export interface WecomMediaPayload {
  /** Download URL (encrypted; decrypted with `aeskey`). */
  url?: string;
  /** Per-message AES key (WS mode); webhook mode falls back to encodingAESKey. */
  aeskey?: string;
  /** Original file name (file messages). */
  filename?: string;
  /** Speech-recognition text (voice messages). */
  content?: string;
  /** SDK media id (present on some WS payloads). */
  sdk_media_id?: string;
}

/** A `mixed` message sub-item. */
export interface WecomMixedItem {
  msgtype?: string;
  text?: { content?: string };
  image?: WecomMediaPayload;
  file?: WecomMediaPayload;
  voice?: WecomMediaPayload;
  video?: WecomMediaPayload;
  [key: string]: unknown;
}

/**
 * The raw inbound message as delivered by the WeCom AI-bot callback (WS frame body
 * or a decrypted webhook payload). All content fields are optional because the
 * shape varies by `msgtype`; consumers normalize before reading (see inbound.ts).
 * The index signature keeps forward-compatibility with new upstream fields.
 */
export interface WecomInboundMessage {
  /** Message id (dedup key; AMSS DEDUP-*). */
  msgid?: string;
  /** AI-bot id. */
  aibotid?: string;
  /** Chat type: `"single"` (DM) or `"group"` (AMSS ID-3). */
  chattype?: WecomChatType | string;
  /** Group chat id (present for group messages). */
  chatid?: string;
  /** Single-use webhook reply URL (webhook mode). */
  response_url?: string;
  /** Sender envelope. */
  from?: { userid?: string; corpid?: string; name?: string };
  /** Message type: text, voice, image, file, video, mixed, event, stream, ... */
  msgtype?: string;
  /** Server-side create time (ms or s since epoch; feeds core TS-2). */
  create_time?: number;
  text?: { content?: string };
  voice?: WecomMediaPayload;
  image?: WecomMediaPayload;
  file?: WecomMediaPayload;
  video?: WecomMediaPayload;
  mixed?: { msg_item?: WecomMixedItem[] };
  /** Quoted/replied message (AMSS QUOTE-*). */
  quote?: unknown;
  event?: { eventtype?: string; [key: string]: unknown };
  stream?: { id?: string };
  [key: string]: unknown;
}

/** WS frame headers. */
export interface WecomWsHeaders {
  req_id?: string;
  [key: string]: unknown;
}

/** A raw WeCom WS protocol frame. */
export interface WecomWsFrame {
  cmd?: string;
  headers?: WecomWsHeaders;
  body?: unknown;
  errcode?: number;
  errmsg?: string;
}

/** Native media types accepted by the WS respond/send-media commands. */
export type WecomWsNativeMediaType = "image" | "file" | "voice" | "video";

/** A normalized inbound callback extracted from a WS frame. */
export type WecomWsNormalizedCallback =
  | {
      kind: "message";
      reqId: string;
      msg: WecomInboundMessage;
      target: string;
      msgId?: string;
    }
  | {
      kind: "event";
      reqId: string;
      msg: WecomInboundMessage;
      target: string;
      msgId?: string;
      eventType?: string;
    };

/**
 * A reply message item (stream `msg_item`). Structural mirror of the SDK's
 * `ReplyMsgItem`; defined locally so the pure modules do not import the SDK.
 */
export interface WecomReplyMsgItem {
  msgtype: string;
  image?: { base64?: string; md5?: string; url?: string };
  file?: { media_id?: string; url?: string };
  voice?: { media_id?: string; url?: string };
  video?: { media_id?: string; url?: string };
  text?: { content?: string };
  [key: string]: unknown;
}

/** An inbound media descriptor distilled from a raw message (see inbound-media.ts). */
export interface WecomInboundMediaDescriptor {
  /** Source msgtype that produced this descriptor. */
  msgType: string;
  /** Encrypted download URL. */
  url: string;
  /** AES key for decryption (per-message, else the account encodingAESKey). */
  aesKey?: string;
  /** Original/suggested file name. */
  fileName?: string;
}
