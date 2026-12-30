import { describe, expect, it } from "vitest";

import { describeInboundMedia, extractMediaFromMessage } from "../src/inbound-media.js";
import type { WecomInboundMessage } from "../src/types.js";

describe("extractMediaFromMessage (AMSS-tagged)", () => {
  it("describes an image with its per-message aeskey  [MEDIA-1]", () => {
    const msg: WecomInboundMessage = {
      msgtype: "image",
      image: { url: "https://example.test/e.jpg", aeskey: " key " },
    };
    expect(extractMediaFromMessage(msg)).toEqual({
      msgType: "image",
      url: "https://example.test/e.jpg",
      aesKey: "key",
      fileName: "image.jpg",
    });
  });

  it("describes a file, preserving its filename  [MEDIA-1]", () => {
    expect(
      extractMediaFromMessage({
        msgtype: "file",
        file: { url: "u", filename: "report.pdf", aeskey: "k" },
      }),
    ).toEqual({ msgType: "file", url: "u", aesKey: "k", fileName: "report.pdf" });
  });

  it("describes a voice message with the amr default name  [MEDIA-1]", () => {
    expect(extractMediaFromMessage({ msgtype: "voice", voice: { url: "u", aeskey: "k" } })).toEqual({
      msgType: "voice",
      url: "u",
      aesKey: "k",
      fileName: "voice.amr",
    });
  });

  it("describes a video without a default filename  [MEDIA-1]", () => {
    expect(extractMediaFromMessage({ msgtype: "video", video: { url: "u", aeskey: "k" } })).toEqual({
      msgType: "video",
      url: "u",
      aesKey: "k",
    });
  });

  it("falls back to file.bin for a file without a name", () => {
    expect(extractMediaFromMessage({ msgtype: "file", file: { url: "u" } })).toEqual({
      msgType: "file",
      url: "u",
      fileName: "file.bin",
    });
  });

  it("omits aesKey when the payload carries none (webhook fallback is later)  [MEDIA-2]", () => {
    const descriptor = extractMediaFromMessage({ msgtype: "image", image: { url: "u" } });
    expect(descriptor).toEqual({ msgType: "image", url: "u", fileName: "image.jpg" });
    expect(descriptor && "aesKey" in descriptor).toBe(false);
  });

  it("returns null for a media payload without a url", () => {
    expect(extractMediaFromMessage({ msgtype: "image", image: { aeskey: "k" } })).toBeNull();
    expect(extractMediaFromMessage({ msgtype: "image" })).toBeNull();
  });

  it("returns null for non-media messages", () => {
    expect(extractMediaFromMessage({ msgtype: "text", text: { content: "hi" } })).toBeNull();
    expect(extractMediaFromMessage({ msgtype: "event" })).toBeNull();
  });
});

describe("describeInboundMedia", () => {
  it("yields a single descriptor for a top-level media message", () => {
    expect(describeInboundMedia({ msgtype: "image", image: { url: "u", aeskey: "k" } })).toEqual([
      { msgType: "image", url: "u", aesKey: "k", fileName: "image.jpg" },
    ]);
  });

  it("yields one descriptor per media sub-item of a mixed message, in order", () => {
    const msg: WecomInboundMessage = {
      msgtype: "mixed",
      mixed: {
        msg_item: [
          { msgtype: "text", text: { content: "caption" } },
          { msgtype: "image", image: { url: "img", aeskey: "k1" } },
          { msgtype: "file", file: { url: "doc", filename: "a.pdf", aeskey: "k2" } },
          { msgtype: "voice", voice: { url: "aud", aeskey: "k3" } },
        ],
      },
    };
    expect(describeInboundMedia(msg)).toEqual([
      { msgType: "image", url: "img", aesKey: "k1", fileName: "image.jpg" },
      { msgType: "file", url: "doc", aesKey: "k2", fileName: "a.pdf" },
      { msgType: "voice", url: "aud", aesKey: "k3", fileName: "voice.amr" },
    ]);
  });

  it("skips mixed sub-items without a url", () => {
    expect(
      describeInboundMedia({
        msgtype: "mixed",
        mixed: { msg_item: [{ msgtype: "image", image: {} }, { msgtype: "text", text: { content: "x" } }] },
      }),
    ).toEqual([]);
  });

  it("returns empty for text messages and malformed mixed payloads", () => {
    expect(describeInboundMedia({ msgtype: "text", text: { content: "hi" } })).toEqual([]);
    expect(describeInboundMedia({ msgtype: "mixed" })).toEqual([]);
  });
});
