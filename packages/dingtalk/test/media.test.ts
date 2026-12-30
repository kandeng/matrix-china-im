import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import {
  detectMediaType,
  detectMediaTypeFromContentType,
  mediaTypeForMime,
  getExtensionFromContentType,
  getMsgKeyForMediaType,
  buildMediaMsgParam,
  resolveOutboundMediaType,
  sendMediaDingtalk,
  type DingtalkMediaType,
} from "../src/media.js";
import type { TokenManager } from "../src/token.js";
import { makeFakeFetch, jsonResponse, parseJsonBody } from "./helpers/fake-fetch.js";

interface ClassCase {
  id: string;
  rules: string[];
  kind: string;
  input?: string | null;
  mediaId?: string;
  mediaType?: DingtalkMediaType;
  fileName?: string;
  dataHex?: string;
  mimeType?: string;
  filename?: string;
  maxBytes?: number;
  expected: unknown;
}

const cases = JSON.parse(
  readFileSync("test/fixtures/dingtalk-outbound/media-classification.json", "utf8"),
) as ClassCase[];

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

const stubTokens: TokenManager = {
  getAccessToken: async () => "tok",
  clear: () => undefined,
  isCached: () => false,
};
const CREDS = { clientId: "app", clientSecret: "sec" };

describe("media classification fixtures", () => {
  it("loaded recorded cases", () => {
    expect(cases.length).toBeGreaterThan(0);
  });
  for (const c of cases) {
    it(`${c.id}  [${c.rules.join(", ")}]`, () => {
      switch (c.kind) {
        case "detectMediaType":
          expect(detectMediaType(c.input as string)).toBe(c.expected);
          break;
        case "detectMediaTypeFromContentType":
          expect(detectMediaTypeFromContentType(c.input as string | null)).toBe(
            c.expected,
          );
          break;
        case "mediaTypeForMime":
          expect(mediaTypeForMime(c.input as string)).toBe(c.expected);
          break;
        case "getExtensionFromContentType":
          expect(getExtensionFromContentType(c.input as string | null)).toBe(
            c.expected,
          );
          break;
        case "getMsgKeyForMediaType":
          expect(getMsgKeyForMediaType(c.input as DingtalkMediaType)).toBe(
            c.expected,
          );
          break;
        case "buildMediaMsgParam":
          expect(
            buildMediaMsgParam(
              c.mediaId as string,
              c.mediaType as DingtalkMediaType,
              c.fileName,
            ),
          ).toBe(c.expected);
          break;
        case "resolveOutboundMediaType":
          expect(
            resolveOutboundMediaType(
              {
                mimeType: c.mimeType as string,
                filename: c.filename as string,
                data: hexToBytes(c.dataHex as string),
              },
              c.maxBytes as number,
            ),
          ).toEqual(c.expected);
          break;
        default:
          throw new Error(`unknown fixture kind: ${c.kind}`);
      }
    });
  }
});

describe("sendMediaDingtalk", () => {
  const PNG = hexToBytes("89504e470d0a1a0a");

  it("uploads then sends to the direct endpoint", async () => {
    const fake = makeFakeFetch((url) => {
      if (url.includes("/media/upload")) return jsonResponse(200, { media_id: "mid" });
      if (url.includes("batchSend")) return jsonResponse(200, { processQueryKey: "pq" });
      return jsonResponse(404, {});
    });
    const res = await sendMediaDingtalk(
      {
        creds: CREDS,
        to: "u1",
        chatType: "direct",
        attachment: { mimeType: "image/png", filename: "p.png", data: PNG },
        maxBytes: 1024,
      },
      { tokens: stubTokens, fetchFn: fake.fetchFn, now: () => 3 },
    );
    expect(res).toEqual({ messageId: "pq", conversationId: "u1" });
    expect(fake.calls).toHaveLength(2);
    // The upload URL carries the token in the query string.
    expect(fake.calls[0].url).toContain("type=image");
    const sendBody = parseJsonBody(fake.calls[1]) as Record<string, unknown>;
    expect(sendBody.msgKey).toBe("sampleImageMsg");
    expect(JSON.parse(sendBody.msgParam as string)).toEqual({ photoURL: "mid" });
  });

  it("throws a MediaRejectedError for an oversize attachment", async () => {
    const fake = makeFakeFetch(() => jsonResponse(200, {}));
    await expect(
      sendMediaDingtalk(
        {
          creds: CREDS,
          to: "u1",
          chatType: "direct",
          attachment: { mimeType: "image/png", filename: "big.png", data: PNG },
          maxBytes: 4,
        },
        { tokens: stubTokens, fetchFn: fake.fetchFn },
      ),
    ).rejects.toMatchObject({ name: "MediaRejectedError" });
    expect(fake.calls).toHaveLength(0);
  });

  it("surfaces an upload errcode as an error", async () => {
    const fake = makeFakeFetch(() =>
      jsonResponse(200, { errcode: 40001, errmsg: "bad token" }),
    );
    await expect(
      sendMediaDingtalk(
        {
          creds: CREDS,
          to: "u1",
          chatType: "direct",
          attachment: { mimeType: "image/png", filename: "p.png", data: PNG },
          maxBytes: 1024,
        },
        { tokens: stubTokens, fetchFn: fake.fetchFn },
      ),
    ).rejects.toThrow(/bad token/);
  });
});
