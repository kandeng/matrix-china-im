import { describe, expect, it } from "vitest";

import type { MediaAttachment, OutboundMessage } from "@matrix-china-im/core";
import {
  WecomSendError,
  chunkMarkdown,
  classifyWecomError,
  createOutboundSender,
  mediaTypeForMime,
  resolveOutboundMediaType,
  resolveProactiveChatId,
  type OutboundTransport,
} from "../src/outbound.js";
import type { WecomWsFrame, WecomWsNativeMediaType } from "../src/types.js";

const PNG_BYTES = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

function attachment(overrides: Partial<MediaAttachment> = {}): MediaAttachment {
  return { mimeType: "image/png", filename: "p.png", data: PNG_BYTES, ...overrides };
}

function outbound(overrides: Partial<OutboundMessage> = {}): OutboundMessage {
  return {
    platform: "wecom",
    remoteConversationId: "alice",
    senderDisplayName: "Bot",
    ...overrides,
  };
}

interface FakeCall {
  kind: "sendMessage" | "uploadMedia" | "sendMediaMessage";
  args: unknown[];
}

function fakeTransport(opts: {
  sendResponse?: WecomWsFrame;
  mediaResponse?: WecomWsFrame;
  uploadResponse?: { media_id?: string };
  onSend?: () => void;
} = {}): { transport: OutboundTransport; calls: FakeCall[] } {
  const calls: FakeCall[] = [];
  const transport: OutboundTransport = {
    async sendMessage(chatId, body) {
      calls.push({ kind: "sendMessage", args: [chatId, body] });
      opts.onSend?.();
      return opts.sendResponse ?? { errcode: 0 };
    },
    async uploadMedia(data, uploadOpts) {
      calls.push({ kind: "uploadMedia", args: [data, uploadOpts] });
      return opts.uploadResponse ?? { media_id: "media-1" };
    },
    async sendMediaMessage(chatId, mediaType, mediaId) {
      calls.push({ kind: "sendMediaMessage", args: [chatId, mediaType, mediaId] });
      return opts.mediaResponse ?? { errcode: 0 };
    },
  };
  return { transport, calls };
}

describe("chunkMarkdown", () => {
  it("keeps short text as a single chunk", () => {
    expect(chunkMarkdown("hello", 100)).toEqual(["hello"]);
  });

  it("splits at blank-line block boundaries", () => {
    const chunks = chunkMarkdown("aaaa\n\nbbbb\n\ncccc", 9);
    expect(chunks).toEqual(["aaaa", "bbbb", "cccc"]);
  });

  it("hard-splits an oversized single block", () => {
    const chunks = chunkMarkdown("abcdefghij", 4);
    expect(chunks).toEqual(["abcd", "efgh", "ij"]);
  });

  it("does not split a fenced code block at an interior blank line", () => {
    const text = "```js\nconst a = 1;\n\nconst b = 2;\n```";
    expect(chunkMarkdown(text, 1000)).toEqual([text]);
  });
});

describe("mediaTypeForMime / resolveProactiveChatId", () => {
  it("maps mime families to WeCom native media types", () => {
    expect(mediaTypeForMime("image/png")).toBe("image");
    expect(mediaTypeForMime("audio/mpeg")).toBe("voice");
    expect(mediaTypeForMime("video/mp4")).toBe("video");
    expect(mediaTypeForMime("application/pdf")).toBe("file");
  });

  it("strips routing prefixes from a proactive target", () => {
    expect(resolveProactiveChatId("group:room-1")).toBe("room-1");
    expect(resolveProactiveChatId("user:alice")).toBe("alice");
    expect(resolveProactiveChatId("alice")).toBe("alice");
  });
});

describe("resolveOutboundMediaType (AMSS MEDIA-1/2)", () => {
  it("gates a valid image by sniffed mime", () => {
    expect(resolveOutboundMediaType(attachment(), 1024)).toEqual({
      ok: true,
      mediaType: "image",
      mime: "image/png",
      size: PNG_BYTES.byteLength,
    });
  });

  it("rejects an oversize attachment", () => {
    expect(resolveOutboundMediaType(attachment(), 4)).toEqual({ ok: false, error: "oversize" });
  });
});

describe("classifyWecomError", () => {
  it("surfaces a media rejection code and is not retriable", () => {
    const err = new Error("WeCom media rejected: oversize (p.png)");
    err.name = "MediaRejectedError";
    const result = classifyWecomError(err, outbound({ media: [attachment()] }));
    expect(result).toEqual({ ok: false, retriable: false, errorCode: "oversize" });
  });

  it("marks frequency-limit errcodes retriable", () => {
    const result = classifyWecomError(new WecomSendError("busy", 45009), outbound());
    expect(result.ok).toBe(false);
    expect(result.retriable).toBe(true);
  });

  it("marks permission errcodes non-retriable", () => {
    const result = classifyWecomError(new WecomSendError("denied", 48002), outbound());
    expect(result.retriable).toBe(false);
  });

  it("marks transport disconnects retriable", () => {
    const result = classifyWecomError(new Error("ws not connected"), outbound());
    expect(result.retriable).toBe(true);
  });
});

describe("createOutboundSender", () => {
  const config = { textChunkLimit: 2000, maxMediaBytes: 10 * 1024 * 1024 };

  it("sends text as a markdown message", async () => {
    const { transport, calls } = fakeTransport({ sendResponse: { errcode: 0, body: { msgid: "m-1" } } });
    const sender = createOutboundSender(config, { transport });
    const result = await sender.send(outbound({ text: "hello" }));

    expect(result).toEqual({ ok: true, retriable: false, remoteMessageId: "m-1" });
    expect(calls).toEqual([
      { kind: "sendMessage", args: ["alice", { msgtype: "markdown", markdown: { content: "hello" } }] },
    ]);
  });

  it("chunks long text into multiple markdown sends", async () => {
    const { transport, calls } = fakeTransport();
    const sender = createOutboundSender({ textChunkLimit: 4, maxMediaBytes: 1024 }, { transport });
    const result = await sender.send(outbound({ text: "aaaaaaaa\n\nbbbbbbbb" }));

    expect(result.ok).toBe(true);
    expect(calls.map((c) => (c.args[1] as { markdown: { content: string } }).markdown.content)).toEqual([
      "aaaa",
      "aaaa",
      "bbbb",
      "bbbb",
    ]);
  });

  it("uploads then sends media as a native message", async () => {
    const { transport, calls } = fakeTransport({ uploadResponse: { media_id: "mid-9" } });
    const sender = createOutboundSender(config, { transport });
    const result = await sender.send(outbound({ media: [attachment()] }));

    expect(result.ok).toBe(true);
    expect(calls.map((c) => c.kind)).toEqual(["uploadMedia", "sendMediaMessage"]);
    expect(calls[1].args).toEqual(["alice", "image" as WecomWsNativeMediaType, "mid-9"]);
  });

  it("rejects an oversize attachment without uploading", async () => {
    const { transport, calls } = fakeTransport();
    const sender = createOutboundSender({ textChunkLimit: 2000, maxMediaBytes: 4 }, { transport });
    const result = await sender.send(outbound({ media: [attachment()] }));

    expect(result).toEqual({ ok: false, retriable: false, errorCode: "oversize" });
    expect(calls).toEqual([]);
  });

  it("classifies a non-zero errcode response as a failure", async () => {
    const { transport } = fakeTransport({ sendResponse: { errcode: 45009, errmsg: "freq limit" } });
    const sender = createOutboundSender(config, { transport });
    const result = await sender.send(outbound({ text: "hi" }));

    expect(result.ok).toBe(false);
    expect(result.retriable).toBe(true);
  });

  it("fails when an upload returns no media_id", async () => {
    const { transport } = fakeTransport({ uploadResponse: {} });
    const sender = createOutboundSender(config, { transport });
    const result = await sender.send(outbound({ media: [attachment()] }));

    expect(result.ok).toBe(false);
    expect(result.retriable).toBe(false);
  });

  it("treats an empty message as a no-op success", async () => {
    const { transport, calls } = fakeTransport();
    const sender = createOutboundSender(config, { transport });
    const result = await sender.send(outbound({ text: "   " }));

    expect(result).toEqual({ ok: true, retriable: false });
    expect(calls).toEqual([]);
  });

  it("fails when the conversation id is empty", async () => {
    const { transport } = fakeTransport();
    const sender = createOutboundSender(config, { transport });
    const result = await sender.send(outbound({ remoteConversationId: "", text: "hi" }));

    expect(result).toEqual({ ok: false, retriable: false });
  });
});
