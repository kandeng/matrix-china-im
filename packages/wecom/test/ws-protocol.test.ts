import { describe, expect, it } from "vitest";

import {
  buildWecomWsPingCommand,
  buildWecomWsRespondMediaCommand,
  buildWecomWsRespondMessageCommand,
  buildWecomWsRespondWelcomeCommand,
  buildWecomWsSendMessageCommand,
  buildWecomWsSubscribeCommand,
  buildWecomWsUpdateTemplateCardCommand,
  createWecomWsReqId,
  createWecomWsStreamId,
  normalizeWecomWsCallback,
  resolveWecomWsTarget,
  resolveWecomWsUrl,
} from "../src/ws-protocol.js";
import { DEFAULT_WECOM_WS_URL, type WecomCredentials } from "../src/config.js";

function wsCredentials(overrides: Partial<WecomCredentials> = {}): WecomCredentials {
  return {
    mode: "ws",
    botId: "bot-1",
    secret: "sekrit",
    token: "",
    encodingAESKey: "",
    receiveId: "",
    wsUrl: "",
    ...overrides,
  };
}

describe("wecom ws protocol", () => {
  it("normalizes message callbacks", () => {
    const callback = normalizeWecomWsCallback({
      cmd: "aibot_msg_callback",
      headers: { req_id: "req-1" },
      body: {
        msgid: "msg-1",
        chattype: "group",
        chatid: "chat-1",
        from: { userid: "user-1" },
        msgtype: "text",
        text: { content: "hello" },
      },
    });

    expect(callback).not.toBeNull();
    expect(callback?.kind).toBe("message");
    expect(callback?.reqId).toBe("req-1");
    expect(callback?.target).toBe("group:chat-1");
    expect(callback?.msgId).toBe("msg-1");
  });

  it("normalizes event callbacks with an event type", () => {
    const callback = normalizeWecomWsCallback({
      cmd: "aibot_event_callback",
      headers: { req_id: "req-9" },
      body: {
        chattype: "single",
        from: { userid: "alice" },
        msgtype: "event",
        event: { eventtype: "enter_chat" },
      },
    });

    expect(callback?.kind).toBe("event");
    expect(callback?.target).toBe("user:alice");
    expect(callback && callback.kind === "event" ? callback.eventType : undefined).toBe(
      "enter_chat",
    );
  });

  it("ignores non-callback frames and frames without a req_id", () => {
    expect(normalizeWecomWsCallback({ cmd: "pong", headers: { req_id: "r" }, body: {} })).toBeNull();
    expect(
      normalizeWecomWsCallback({ cmd: "aibot_msg_callback", body: { msgtype: "text" } }),
    ).toBeNull();
  });

  it("resolves direct targets from inbound payloads", () => {
    expect(resolveWecomWsTarget({ chattype: "single", from: { userid: "alice" } })).toBe(
      "user:alice",
    );
    expect(resolveWecomWsTarget({ chattype: "group", chatid: "g-1" })).toBe("group:g-1");
    expect(resolveWecomWsTarget({ chattype: "group" })).toBe("group:unknown");
    expect(resolveWecomWsTarget({})).toBe("user:unknown");
  });

  it("builds the subscribe command from credentials", () => {
    const frame = buildWecomWsSubscribeCommand(wsCredentials({ botId: "b", secret: "s" }));
    expect(frame.cmd).toBe("aibot_subscribe");
    expect(frame.headers?.req_id).toBeTruthy();
    expect(frame.body).toEqual({ bot_id: "b", secret: "s" });
  });

  it("builds a ping command with an injectable req id", () => {
    expect(buildWecomWsPingCommand("req-ping")).toEqual({
      cmd: "ping",
      headers: { req_id: "req-ping" },
    });
  });

  it("builds stream and welcome reply commands", () => {
    expect(
      buildWecomWsRespondMessageCommand({
        reqId: "req-1",
        streamId: "stream-1",
        content: "chunk",
        finish: false,
      }),
    ).toEqual({
      cmd: "aibot_respond_msg",
      headers: { req_id: "req-1" },
      body: {
        msgtype: "stream",
        stream: { id: "stream-1", finish: false, content: "chunk" },
      },
    });

    expect(
      buildWecomWsRespondMessageCommand({
        reqId: "req-1",
        streamId: "stream-1",
        content: "chunk",
        finish: true,
        msgItems: [{ msgtype: "image", image: { base64: "abc", md5: "def" } }],
      }),
    ).toEqual({
      cmd: "aibot_respond_msg",
      headers: { req_id: "req-1" },
      body: {
        msgtype: "stream",
        stream: {
          id: "stream-1",
          finish: true,
          content: "chunk",
          msg_item: [{ msgtype: "image", image: { base64: "abc", md5: "def" } }],
        },
      },
    });

    expect(buildWecomWsRespondWelcomeCommand({ reqId: "req-2", content: "welcome" })).toEqual({
      cmd: "aibot_respond_welcome_msg",
      headers: { req_id: "req-2" },
      body: { msgtype: "text", text: { content: "welcome" } },
    });
  });

  it("omits empty content and only attaches msg_items on finish", () => {
    const midChunk = buildWecomWsRespondMessageCommand({
      reqId: "r",
      streamId: "s",
      content: "   ",
      finish: false,
      msgItems: [{ msgtype: "text", text: { content: "x" } }],
    });
    expect(midChunk.body).toEqual({ msgtype: "stream", stream: { id: "s", finish: false } });
  });

  it("builds a native media respond command", () => {
    expect(
      buildWecomWsRespondMediaCommand({ reqId: "req-m", mediaType: "image", mediaId: "media-1" }),
    ).toEqual({
      cmd: "aibot_respond_msg",
      headers: { req_id: "req-m" },
      body: { msgtype: "image", image: { media_id: "media-1" } },
    });
  });

  it("builds a template card update command", () => {
    expect(
      buildWecomWsUpdateTemplateCardCommand({ reqId: "req-c", templateCard: { id: "card" } }),
    ).toEqual({
      cmd: "aibot_respond_update_msg",
      headers: { req_id: "req-c" },
      body: { response_type: "update_template_card", template_card: { id: "card" } },
    });
  });

  it("builds proactive send commands", () => {
    const command = buildWecomWsSendMessageCommand({
      chatId: "user-1",
      body: { msgtype: "markdown", markdown: { content: "hello" } },
    });

    expect(command.cmd).toBe("aibot_send_msg");
    expect(command.headers?.req_id).toBeTruthy();
    expect(command.body).toEqual({
      chatid: "user-1",
      msgtype: "markdown",
      markdown: { content: "hello" },
    });
  });

  it("resolves the ws url with a default fallback", () => {
    expect(resolveWecomWsUrl(wsCredentials({ wsUrl: "  " }))).toBe(DEFAULT_WECOM_WS_URL);
    expect(resolveWecomWsUrl(wsCredentials({ wsUrl: "wss://example.test/ws" }))).toBe(
      "wss://example.test/ws",
    );
  });

  it("generates unique req and stream ids", () => {
    expect(createWecomWsReqId()).not.toBe(createWecomWsReqId());
    expect(createWecomWsStreamId()).toMatch(/^[0-9a-f]{32}$/);
  });
});
