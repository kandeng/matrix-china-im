import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import type { OutboundMessage } from "@matrix-china-im/core";
import {
  chunkMarkdown,
  parseTarget,
  isGroupConversation,
  createOutboundSender,
} from "../src/outbound.js";
import { extractTitle, DEFAULT_MARKDOWN_TITLE } from "../src/send.js";
import type { TokenManager } from "../src/token.js";
import {
  makeFakeFetch,
  jsonResponse,
  parseJsonBody,
} from "./helpers/fake-fetch.js";

interface ChunkCase {
  id: string;
  rules: string[];
  text: string;
  limit: number;
  expected: string[];
}

const chunkCases = JSON.parse(
  readFileSync("test/fixtures/dingtalk-outbound/chunking.json", "utf8"),
) as ChunkCase[];

const stubTokens: TokenManager = {
  getAccessToken: async () => "tok",
  clear: () => undefined,
  isCached: () => false,
};

const CREDS = { clientId: "cid-app", clientSecret: "sec" };
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

describe("chunkMarkdown fixtures", () => {
  it("loaded recorded cases", () => {
    expect(chunkCases.length).toBeGreaterThan(0);
  });
  for (const c of chunkCases) {
    it(`${c.id}  [${c.rules.join(", ")}]`, () => {
      const chunks = chunkMarkdown(c.text, c.limit);
      expect(chunks).toEqual(c.expected);
      // Every chunk respects the limit (except a non-positive passthrough).
      if (c.limit > 0) {
        for (const ch of chunks) expect(ch.length).toBeLessThanOrEqual(c.limit);
      }
    });
  }
});

describe("isGroupConversation / parseTarget", () => {
  it("classifies 'cid'-prefixed ids as groups", () => {
    expect(isGroupConversation("cidAbc==")).toBe(true);
    expect(isGroupConversation("user123")).toBe(false);
  });
  it("honours explicit chat:/user: prefixes", () => {
    expect(parseTarget("chat:xyz")).toEqual({ id: "xyz", chatType: "group" });
    expect(parseTarget("user:xyz")).toEqual({ id: "xyz", chatType: "direct" });
    expect(parseTarget("cidxyz")).toEqual({ id: "cidxyz", chatType: "group" });
    expect(parseTarget("staff1")).toEqual({ id: "staff1", chatType: "direct" });
  });
});

describe("extractTitle", () => {
  it("strips leading markdown punctuation and truncates", () => {
    expect(extractTitle("# Heading here", "d")).toBe("Heading here");
    expect(extractTitle("   > quoted", "d")).toBe("quoted");
    expect(extractTitle("x".repeat(40), "d")).toBe("x".repeat(20));
  });
  it("falls back to the default for blank/empty text", () => {
    expect(extractTitle("", DEFAULT_MARKDOWN_TITLE)).toBe("Matrix China");
    expect(extractTitle("   \n  ", DEFAULT_MARKDOWN_TITLE)).toBe("Matrix China");
  });
  it("uses the first non-empty line", () => {
    expect(extractTitle("\n\nsecond line\nthird", "d")).toBe("second line");
  });
});

describe("createOutboundSender.send (text)", () => {
  it("sends a direct markdown message and returns the processQueryKey", async () => {
    const fake = makeFakeFetch((url) => {
      if (url.includes("oToMessages/batchSend")) {
        return jsonResponse(200, { processQueryKey: "pq1" });
      }
      return jsonResponse(404, {});
    });
    const sender = createOutboundSender(
      { textChunkLimit: 4000, maxMediaBytes: 1024 },
      { creds: CREDS, fetchFn: fake.fetchFn, tokens: stubTokens, now: () => 7 },
    );
    const out: OutboundMessage = {
      platform: "dingtalk",
      remoteConversationId: "user:u1",
      senderDisplayName: "Alice",
      text: "hello",
    };
    const res = await sender.send(out);
    expect(res).toEqual({ ok: true, retriable: false, remoteMessageId: "pq1" });
    expect(fake.calls).toHaveLength(1);
    const body = parseJsonBody(fake.calls[0]) as Record<string, unknown>;
    expect(body.userIds).toEqual(["u1"]);
    expect(body.msgKey).toBe("sampleMarkdown");
    expect(JSON.parse(body.msgParam as string)).toEqual({
      title: "hello",
      text: "hello",
    });
  });

  it("routes a 'cid' conversation to the group endpoint", async () => {
    const fake = makeFakeFetch((url) => {
      if (url.includes("groupMessages/send")) {
        return jsonResponse(200, { processQueryKey: "gq1" });
      }
      return jsonResponse(404, {});
    });
    const sender = createOutboundSender(
      { textChunkLimit: 4000, maxMediaBytes: 1024 },
      { creds: CREDS, fetchFn: fake.fetchFn, tokens: stubTokens },
    );
    const res = await sender.send({
      platform: "dingtalk",
      remoteConversationId: "cidRoom==",
      senderDisplayName: "Alice",
      text: "hi group",
    });
    expect(res.ok).toBe(true);
    const body = parseJsonBody(fake.calls[0]) as Record<string, unknown>;
    expect(body.openConversationId).toBe("cidRoom==");
  });

  it("splits text exceeding the chunk limit into multiple sends", async () => {
    const fake = makeFakeFetch(() => jsonResponse(200, { processQueryKey: "k" }));
    const sender = createOutboundSender(
      { textChunkLimit: 4, maxMediaBytes: 1024 },
      { creds: CREDS, fetchFn: fake.fetchFn, tokens: stubTokens },
    );
    await sender.send({
      platform: "dingtalk",
      remoteConversationId: "user:u1",
      senderDisplayName: "Alice",
      text: "abcdefgh",
    });
    expect(fake.calls).toHaveLength(2); // "abcd" + "efgh"
  });

  it("is a no-op success for an empty message", async () => {
    const fake = makeFakeFetch(() => jsonResponse(200, {}));
    const sender = createOutboundSender(
      { textChunkLimit: 4000, maxMediaBytes: 1024 },
      { creds: CREDS, fetchFn: fake.fetchFn, tokens: stubTokens },
    );
    const res = await sender.send({
      platform: "dingtalk",
      remoteConversationId: "user:u1",
      senderDisplayName: "Alice",
      text: "   ",
    });
    expect(res).toEqual({ ok: true, retriable: false });
    expect(fake.calls).toHaveLength(0);
  });
});

describe("createOutboundSender.send (media)", () => {
  it("uploads then sends a media attachment", async () => {
    const fake = makeFakeFetch((url) => {
      if (url.includes("/media/upload")) return jsonResponse(200, { media_id: "mid" });
      if (url.includes("oToMessages/batchSend")) {
        return jsonResponse(200, { processQueryKey: "mpq" });
      }
      return jsonResponse(404, {});
    });
    const sender = createOutboundSender(
      { textChunkLimit: 4000, maxMediaBytes: 1024 },
      { creds: CREDS, fetchFn: fake.fetchFn, tokens: stubTokens },
    );
    const res = await sender.send({
      platform: "dingtalk",
      remoteConversationId: "user:u1",
      senderDisplayName: "Alice",
      media: [{ mimeType: "image/png", filename: "p.png", data: PNG }],
    });
    expect(res).toEqual({ ok: true, retriable: false, remoteMessageId: "mpq" });
    expect(fake.calls.map((c) => c.url.split("?")[0])).toEqual([
      "https://oapi.dingtalk.com/media/upload",
      "https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend",
    ]);
    const sendBody = parseJsonBody(fake.calls[1]) as Record<string, unknown>;
    expect(sendBody.msgKey).toBe("sampleImageMsg");
  });

  it("rejects an oversize attachment with an F.3 code, non-retriable", async () => {
    const fake = makeFakeFetch(() => jsonResponse(200, {}));
    const sender = createOutboundSender(
      { textChunkLimit: 4000, maxMediaBytes: 4 },
      { creds: CREDS, fetchFn: fake.fetchFn, tokens: stubTokens },
    );
    const res = await sender.send({
      platform: "dingtalk",
      remoteConversationId: "user:u1",
      senderDisplayName: "Alice",
      media: [{ mimeType: "image/png", filename: "big.png", data: PNG }],
    });
    expect(res).toEqual({ ok: false, retriable: false, errorCode: "oversize" });
    expect(fake.calls).toHaveLength(0); // never uploaded
  });

  it("caches the group classification per conversation", () => {
    const sender = createOutboundSender(
      { textChunkLimit: 4000, maxMediaBytes: 1024 },
      { creds: CREDS, tokens: stubTokens },
    );
    expect(sender.isGroup("cidA")).toBe(true);
    expect(sender.isGroup("cidA")).toBe(true);
    expect(sender.isGroup("u1")).toBe(false);
  });
});
