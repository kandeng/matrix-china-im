/**
 * WeCom WS protocol frame builders + callback normalization (pure).
 *
 * Ported from openclaw-china `extensions/wecom/src/ws-protocol.ts` (MIT, version
 * 2026.3.9-1); see /THIRD_PARTY_NOTICES.txt and /vendor/UPSTREAM.md.
 *
 * The frame *types* live in ./types.js (so `export *` in index.ts does not
 * collide); this module holds only the frame *functions*. The upstream
 * `ResolvedWecomAccount` (a Moltbot `ChannelPlugin` shape) is replaced by this
 * bridge's hand-rolled `WecomCredentials` from ./config.js. Everything here is
 * side-effect free and deterministic given an injected req/stream id, so the
 * whole WS protocol surface is unit-testable offline against recorded fixtures.
 */
import crypto from "node:crypto";

import type {
  WecomInboundMessage,
  WecomReplyMsgItem,
  WecomWsFrame,
  WecomWsNativeMediaType,
  WecomWsNormalizedCallback,
} from "./types.js";
import { DEFAULT_WECOM_WS_URL, type WecomCredentials } from "./config.js";

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord {
  return value && typeof value === "object" ? (value as JsonRecord) : {};
}

/** Generate a request id for an outbound frame header. */
export function createWecomWsReqId(): string {
  return crypto.randomUUID();
}

/** Generate a stream id for an in-turn streaming reply. */
export function createWecomWsStreamId(): string {
  return crypto.randomBytes(16).toString("hex");
}

/** Build the `aibot_subscribe` frame that authenticates the WS connection. */
export function buildWecomWsSubscribeCommand(
  credentials: WecomCredentials,
): WecomWsFrame {
  return {
    cmd: "aibot_subscribe",
    headers: {
      req_id: createWecomWsReqId(),
    },
    body: {
      bot_id: credentials.botId,
      secret: credentials.secret,
    },
  };
}

/** Build a keep-alive `ping` frame. */
export function buildWecomWsPingCommand(
  reqId: string = createWecomWsReqId(),
): WecomWsFrame {
  return {
    cmd: "ping",
    headers: {
      req_id: reqId,
    },
  };
}

/**
 * Build an in-turn streaming `aibot_respond_msg` frame. `msgItems` are only
 * attached on the final (`finish: true`) chunk, matching upstream.
 */
export function buildWecomWsRespondMessageCommand(params: {
  reqId: string;
  streamId: string;
  content?: string;
  finish: boolean;
  msgItems?: WecomReplyMsgItem[];
}): WecomWsFrame {
  const body: JsonRecord = {
    msgtype: "stream",
    stream: {
      id: params.streamId,
      finish: params.finish,
    },
  };
  const trimmed = params.content?.trim();
  if (trimmed) {
    (body.stream as JsonRecord).content = trimmed;
  }
  if (params.finish && Array.isArray(params.msgItems) && params.msgItems.length > 0) {
    (body.stream as JsonRecord).msg_item = params.msgItems;
  }
  return {
    cmd: "aibot_respond_msg",
    headers: {
      req_id: params.reqId,
    },
    body,
  };
}

/** Build an in-turn native-media `aibot_respond_msg` frame. */
export function buildWecomWsRespondMediaCommand(params: {
  reqId: string;
  mediaType: WecomWsNativeMediaType;
  mediaId: string;
}): WecomWsFrame {
  return {
    cmd: "aibot_respond_msg",
    headers: {
      req_id: params.reqId,
    },
    body: {
      msgtype: params.mediaType,
      [params.mediaType]: {
        media_id: params.mediaId,
      },
    },
  };
}

/** Build an `aibot_respond_welcome_msg` frame (enter-chat greeting). */
export function buildWecomWsRespondWelcomeCommand(params: {
  reqId: string;
  content: string;
}): WecomWsFrame {
  return {
    cmd: "aibot_respond_welcome_msg",
    headers: {
      req_id: params.reqId,
    },
    body: {
      msgtype: "text",
      text: {
        content: params.content,
      },
    },
  };
}

/** Build an `aibot_respond_update_msg` frame that updates a template card. */
export function buildWecomWsUpdateTemplateCardCommand(params: {
  reqId: string;
  templateCard: Record<string, unknown>;
}): WecomWsFrame {
  return {
    cmd: "aibot_respond_update_msg",
    headers: {
      req_id: params.reqId,
    },
    body: {
      response_type: "update_template_card",
      template_card: params.templateCard,
    },
  };
}

/** Build a proactive `aibot_send_msg` frame (out-of-turn push). */
export function buildWecomWsSendMessageCommand(params: {
  chatId: string;
  body: Record<string, unknown>;
}): WecomWsFrame {
  return {
    cmd: "aibot_send_msg",
    headers: {
      req_id: createWecomWsReqId(),
    },
    body: {
      chatid: params.chatId,
      ...params.body,
    },
  };
}

/**
 * Resolve the routing target of an inbound message: `group:<chatid>` for group
 * chats, else `user:<userid>`. Mirrors upstream `resolveWecomWsTarget`.
 */
export function resolveWecomWsTarget(msg: WecomInboundMessage): string {
  const chatType = String(msg.chattype ?? "").toLowerCase() === "group" ? "group" : "single";
  if (chatType === "group") {
    const chatId = String(msg.chatid ?? "").trim() || "unknown";
    return `group:${chatId}`;
  }
  const senderId = String(msg.from?.userid ?? "").trim() || "unknown";
  return `user:${senderId}`;
}

/**
 * Normalize a raw WS frame into a message/event callback, or null when the frame
 * is not a callback (or lacks a req_id/body). Mirrors upstream
 * `normalizeWecomWsCallback`.
 */
export function normalizeWecomWsCallback(
  frame: WecomWsFrame,
): WecomWsNormalizedCallback | null {
  const cmd = String(frame.cmd ?? "").trim();
  if (cmd !== "aibot_msg_callback" && cmd !== "aibot_event_callback") {
    return null;
  }
  const reqId = String(frame.headers?.req_id ?? "").trim();
  const body = asRecord(frame.body) as unknown as WecomInboundMessage;
  if (!reqId || !body || typeof body !== "object") {
    return null;
  }
  const msg = body;
  const target = resolveWecomWsTarget(msg);
  const msgId = typeof msg.msgid === "string" ? msg.msgid.trim() || undefined : undefined;
  if (cmd === "aibot_msg_callback") {
    const result: WecomWsNormalizedCallback = { kind: "message", reqId, msg, target };
    if (msgId !== undefined) (result as { msgId?: string }).msgId = msgId;
    return result;
  }
  const eventType =
    String((msg as { event?: { eventtype?: string } }).event?.eventtype ?? "").trim() || undefined;
  const result: WecomWsNormalizedCallback = { kind: "event", reqId, msg, target };
  if (msgId !== undefined) (result as { msgId?: string }).msgId = msgId;
  if (eventType !== undefined) (result as { eventType?: string }).eventType = eventType;
  return result;
}

/** Resolve the WS endpoint, falling back to the WeCom default. */
export function resolveWecomWsUrl(credentials: WecomCredentials): string {
  const configured = credentials.wsUrl.trim();
  return configured || DEFAULT_WECOM_WS_URL;
}
