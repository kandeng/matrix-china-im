import { describe, it, expect } from "vitest";
import {
  describeInboundMedia,
  extractFileFromMessage,
  parseRichTextMessage,
  resolveAudioRecognition,
} from "../src/inbound-media.js";
import type { DingtalkRawMessage } from "../src/types.js";

describe("extractFileFromMessage", () => {
  it("returns null for non-media and invalid inputs", () => {
    expect(extractFileFromMessage(null)).toBeNull();
    expect(extractFileFromMessage("nope")).toBeNull();
    expect(extractFileFromMessage({ msgtype: "text", text: { content: "hi" } })).toBeNull();
    expect(extractFileFromMessage({ msgtype: "picture", content: {} })).toBeNull(); // no code
  });

  it("extracts a picture download code", () => {
    expect(
      extractFileFromMessage({ msgtype: "picture", content: { downloadCode: "dc" } }),
    ).toEqual({ downloadCode: "dc", msgType: "picture" });
  });

  it("parses content delivered as a JSON string", () => {
    expect(
      extractFileFromMessage({ msgtype: "file", content: '{"downloadCode":"f1","fileName":"a.pdf","fileSize":10}' }),
    ).toEqual({ downloadCode: "f1", msgType: "file", fileName: "a.pdf", fileSize: 10 });
  });
});

describe("resolveAudioRecognition", () => {
  const audio = (content: unknown): DingtalkRawMessage => ({
    senderId: "a",
    senderNick: "n",
    conversationType: "1",
    conversationId: "c",
    msgtype: "audio",
    content: content as DingtalkRawMessage["content"],
  });

  it("is undefined for non-audio messages", () => {
    expect(
      resolveAudioRecognition({
        senderId: "a",
        senderNick: "n",
        conversationType: "1",
        conversationId: "c",
        msgtype: "text",
        text: { content: "x" },
      }),
    ).toBeUndefined();
  });

  it("trims a present recognition and rejects blanks", () => {
    expect(resolveAudioRecognition(audio({ recognition: "  hi  " }))).toBe("hi");
    expect(resolveAudioRecognition(audio({ recognition: "   " }))).toBeUndefined();
    expect(resolveAudioRecognition(audio({}))).toBeUndefined();
  });
});

describe("parseRichTextMessage", () => {
  it("returns null for non-richText messages", () => {
    expect(parseRichTextMessage({ msgtype: "text" })).toBeNull();
  });

  it("handles type-less text nodes and collects parts in order", () => {
    const res = parseRichTextMessage({
      msgtype: "richText",
      content: {
        richText: [
          { text: "noType" },
          { type: "picture", downloadCode: "p1" },
          { type: "at", userId: "bot" },
          { type: "text", text: "tail" },
        ],
      },
    });
    expect(res).not.toBeNull();
    expect(res?.textParts).toEqual(["noType", "tail"]);
    expect(res?.imageCodes).toEqual(["p1"]);
    expect(res?.mentions).toEqual(["bot"]);
    expect(res?.elements).toEqual([
      { type: "text", text: "noType" },
      { type: "picture", downloadCode: "p1" },
      { type: "at", userId: "bot" },
      { type: "text", text: "tail" },
    ]);
  });
});

describe("describeInboundMedia", () => {
  it("yields one descriptor per richText picture, in order", () => {
    const raw: DingtalkRawMessage = {
      senderId: "a",
      senderNick: "n",
      conversationType: "1",
      conversationId: "c",
      msgtype: "richText",
      content: {
        richText: [
          { type: "picture", downloadCode: "p1" },
          { type: "text", text: "cap" },
          { type: "picture", pictureDownloadCode: "p2" },
        ],
      },
    };
    expect(describeInboundMedia(raw)).toEqual([
      { downloadCode: "p1", msgType: "picture" },
      { downloadCode: "p2", msgType: "picture" },
    ]);
  });

  it("yields nothing for a plain text message", () => {
    expect(
      describeInboundMedia({
        senderId: "a",
        senderNick: "n",
        conversationType: "1",
        conversationId: "c",
        msgtype: "text",
        text: { content: "hi" },
      }),
    ).toEqual([]);
  });
});
