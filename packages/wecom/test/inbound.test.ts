import { describe, expect, it } from "vitest";

import {
  extractWecomContent,
  rawToInbound,
  resolveChatId,
  resolveChatType,
  resolveMentionedBot,
  resolveSenderId,
  resolveWecomText,
} from "../src/inbound.js";
import type { WecomInboundMessage } from "../src/types.js";

const RECEIVED_AT = 1_700_000_000_000;

describe("rawToInbound (AMSS-tagged)", () => {
  it("normalizes a DM text message  [ID-3, TS-2, SANITIZE-1]", () => {
    const raw: WecomInboundMessage = {
      msgid: "m-1",
      chattype: "single",
      from: { userid: "alice", name: "Alice" },
      msgtype: "text",
      text: { content: "  hello  " },
      create_time: 1_699_999_999_000,
    };
    expect(rawToInbound(raw, { receivedAt: RECEIVED_AT })).toEqual({
      platform: "wecom",
      remoteConversationId: "alice",
      conversationName: "Alice",
      isGroup: false,
      remoteSenderId: "alice",
      senderName: "Alice",
      remoteMessageId: "m-1",
      timestamp: 1_699_999_999_000,
      text: "hello",
    });
  });

  it("derives group-ness from chattype only  [ID-3]", () => {
    const group = rawToInbound(
      {
        msgid: "m-2",
        chattype: "group",
        chatid: "room-9",
        from: { userid: "bob", name: "Bob" },
        msgtype: "text",
        text: { content: "hi" },
      },
      { receivedAt: RECEIVED_AT },
    );
    expect(group.isGroup).toBe(true);
    expect(group.remoteConversationId).toBe("room-9");

    // A remote payload claiming group but with chattype "single" stays a DM.
    const notGroup = rawToInbound(
      { msgid: "m-3", chattype: "single", from: { userid: "bob" }, msgtype: "text" },
      { receivedAt: RECEIVED_AT },
    );
    expect(notGroup.isGroup).toBe(false);
  });

  it("falls back to the local receive time when create_time is absent  [TS-2]", () => {
    const msg = rawToInbound(
      { msgid: "m-4", chattype: "single", from: { userid: "alice" }, msgtype: "text" },
      { receivedAt: RECEIVED_AT },
    );
    expect(msg.timestamp).toBe(RECEIVED_AT);
  });

  it("synthesizes a deterministic message id when msgid is missing  [DEDUP-1]", () => {
    const msg = rawToInbound(
      { chattype: "single", from: { userid: "alice" }, msgtype: "text", text: { content: "x" } },
      { receivedAt: RECEIVED_AT },
    );
    expect(msg.remoteMessageId).toBe(`alice_${RECEIVED_AT}`);
  });

  it("truncates and falls back on display names  [SANITIZE-4, SANITIZE-6]", () => {
    const longName = "n".repeat(250);
    const msg = rawToInbound(
      {
        msgid: "m-5",
        chattype: "single",
        from: { userid: "alice", name: longName },
        msgtype: "text",
        text: { content: "x" },
      },
      { receivedAt: RECEIVED_AT },
    );
    expect(msg.senderName.length).toBeLessThanOrEqual(100);

    const unnamed = rawToInbound(
      { msgid: "m-6", chattype: "single", from: { userid: "alice" }, msgtype: "text" },
      { receivedAt: RECEIVED_AT },
    );
    expect(unnamed.senderName).toBe("alice");
    expect(unnamed.conversationName).toBe("alice");
  });

  it("omits text for media-only messages (media handled separately)  [MEDIA-1]", () => {
    const msg = rawToInbound(
      {
        msgid: "m-7",
        chattype: "single",
        from: { userid: "alice" },
        msgtype: "image",
        image: { url: "https://example.test/e.jpg", aeskey: "k" },
      },
      { receivedAt: RECEIVED_AT },
    );
    expect(msg.text).toBeUndefined();
  });
});

describe("resolveSenderId / resolveChatType / resolveChatId", () => {
  it("resolves the sender id with an unknown fallback", () => {
    expect(resolveSenderId({ from: { userid: " alice " } })).toBe("alice");
    expect(resolveSenderId({ from: {} })).toBe("unknown");
    expect(resolveSenderId({})).toBe("unknown");
  });

  it("resolves chat type case-insensitively", () => {
    expect(resolveChatType({ chattype: "group" })).toBe("group");
    expect(resolveChatType({ chattype: "GROUP" })).toBe("group");
    expect(resolveChatType({ chattype: "single" })).toBe("direct");
    expect(resolveChatType({})).toBe("direct");
  });

  it("resolves chat id by chat type", () => {
    expect(resolveChatId({ chatid: " room " }, "alice", "group")).toBe("room");
    expect(resolveChatId({}, "alice", "group")).toBe("unknown");
    expect(resolveChatId({ chatid: "ignored" }, "alice", "direct")).toBe("alice");
  });
});

describe("extractWecomContent (verbatim upstream)", () => {
  it("renders each message type", () => {
    expect(extractWecomContent({ msgtype: "text", text: { content: "hi" } })).toBe("hi");
    expect(extractWecomContent({ msgtype: "text" })).toBe("");
    expect(extractWecomContent({ msgtype: "voice", voice: { content: "recognized" } })).toBe(
      "recognized",
    );
    expect(extractWecomContent({ msgtype: "voice" })).toBe("[voice]");
    expect(extractWecomContent({ msgtype: "image", image: { url: " u " } })).toBe("[image] u");
    expect(extractWecomContent({ msgtype: "image" })).toBe("[image]");
    expect(extractWecomContent({ msgtype: "file", file: { url: "f" } })).toBe("[file] f");
    expect(extractWecomContent({ msgtype: "event", event: { eventtype: "enter_chat" } })).toBe(
      "[event] enter_chat",
    );
    expect(extractWecomContent({ msgtype: "stream", stream: { id: "s-1" } })).toBe(
      "[stream_refresh] s-1",
    );
    expect(extractWecomContent({ msgtype: "location" })).toBe("[location]");
    expect(extractWecomContent({})).toBe("");
  });

  it("renders mixed messages", () => {
    expect(
      extractWecomContent({
        msgtype: "mixed",
        mixed: {
          msg_item: [
            { msgtype: "text", text: { content: "a" } },
            { msgtype: "image", image: { url: "u" } },
            { msgtype: "video" },
          ],
        },
      }),
    ).toBe("a\n[image] u\n[video]");
    expect(extractWecomContent({ msgtype: "mixed" })).toBe("[mixed]");
  });
});

describe("resolveWecomText (text-only)", () => {
  it("extracts text and voice recognition", () => {
    expect(resolveWecomText({ msgtype: "text", text: { content: " hi " } })).toBe("hi");
    expect(resolveWecomText({ msgtype: "voice", voice: { content: " spoken " } })).toBe("spoken");
  });

  it("keeps only text sub-items of a mixed message", () => {
    expect(
      resolveWecomText({
        msgtype: "mixed",
        mixed: {
          msg_item: [
            { msgtype: "text", text: { content: "line1" } },
            { msgtype: "image", image: { url: "u" } },
            { msgtype: "text", text: { content: "line2" } },
          ],
        },
      }),
    ).toBe("line1\nline2");
  });

  it("returns empty for media-only messages", () => {
    expect(resolveWecomText({ msgtype: "image", image: { url: "u" } })).toBe("");
    expect(resolveWecomText({ msgtype: "file", file: { url: "u" } })).toBe("");
  });
});

describe("resolveMentionedBot", () => {
  it("always admits event callbacks", () => {
    expect(resolveMentionedBot({ msgtype: "event", event: { eventtype: "enter_chat" } })).toBe(true);
  });

  it("detects @-mentions in text and mixed messages", () => {
    expect(resolveMentionedBot({ msgtype: "text", text: { content: "@bot hello" } })).toBe(true);
    expect(resolveMentionedBot({ msgtype: "text", text: { content: "hello" } })).toBe(false);
    expect(
      resolveMentionedBot({
        msgtype: "mixed",
        mixed: { msg_item: [{ msgtype: "text", text: { content: "ping @assistant" } }] },
      }),
    ).toBe(true);
    expect(
      resolveMentionedBot({
        msgtype: "mixed",
        mixed: { msg_item: [{ msgtype: "text", text: { content: "no mention" } }] },
      }),
    ).toBe(false);
  });

  it("is false for media messages", () => {
    expect(resolveMentionedBot({ msgtype: "image", image: { url: "u" } })).toBe(false);
  });
});
