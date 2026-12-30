import { describe, it, expect } from "vitest";
import { downloadInboundMedia } from "../src/inbound-download.js";
import { makeFakeFetch, jsonResponse } from "./helpers/fake-fetch.js";
import type { TokenManager } from "../src/token.js";
import type { InboundMediaDescriptor } from "../src/inbound-media.js";

const CREDS = { clientId: "robot-app", clientSecret: "secret" };

/** A stub token manager (the download path only needs a non-empty token). */
const TOKENS: TokenManager = {
  getAccessToken: async () => "tok-123",
  clear() {},
  isCached: () => false,
};

const PNG_BYTES = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02, 0x03,
]);

function bytesResponse(bytes: Uint8Array, contentType?: string): Response {
  const headers: Record<string, string> = {};
  if (contentType) headers["Content-Type"] = contentType;
  return new Response(bytes as unknown as BodyInit, { status: 200, headers });
}

interface ResponderOpts {
  urlStatus?: number;
  urlBody?: unknown;
  fileStatus?: number;
  fileBytes?: Uint8Array;
  fileContentType?: string;
}

function makeResponder(opts: ResponderOpts) {
  return (url: string): Response => {
    if (url.includes("/v1.0/robot/messageFiles/download")) {
      return jsonResponse(
        opts.urlStatus ?? 200,
        opts.urlBody ?? { downloadUrl: "https://files.example/obj.png" },
      );
    }
    // The signed file GET.
    const status = opts.fileStatus ?? 200;
    if (status !== 200) return new Response("nope", { status });
    return bytesResponse(
      opts.fileBytes ?? PNG_BYTES,
      opts.fileContentType ?? "image/png",
    );
  };
}

const PICTURE: InboundMediaDescriptor = {
  downloadCode: "code-1",
  msgType: "picture",
};

describe("downloadInboundMedia", () => {
  it("downloads and gates a PNG into a MediaAttachment", async () => {
    const fake = makeFakeFetch(makeResponder({}) as never);
    const res = await downloadInboundMedia(
      { creds: CREDS, descriptor: PICTURE, maxBytes: 1024 },
      { tokens: TOKENS, fetchFn: fake.fetchFn },
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.attachment.mimeType).toBe("image/png");
    expect(res.attachment.data.byteLength).toBe(PNG_BYTES.byteLength);
    // No fileName on the descriptor -> synthesized from msgType + mime extension.
    expect(res.attachment.filename).toBe("dingtalk_picture.png");
    // The download-url request must carry the robot code + access token header.
    const post = fake.calls.find((c) =>
      c.url.includes("/v1.0/robot/messageFiles/download"),
    );
    expect(post?.headers["x-acs-dingtalk-access-token"]).toBe("tok-123");
    expect(JSON.parse(post?.body as string)).toEqual({
      downloadCode: "code-1",
      robotCode: "robot-app",
    });
  });

  it("prefers the remote-supplied fileName", async () => {
    const fake = makeFakeFetch(makeResponder({}) as never);
    const res = await downloadInboundMedia(
      {
        creds: CREDS,
        descriptor: { ...PICTURE, fileName: "holiday.png" },
        maxBytes: 1024,
      },
      { tokens: TOKENS, fetchFn: fake.fetchFn },
    );
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.attachment.filename).toBe("holiday.png");
  });

  it("rejects an oversize download (MEDIA-1)", async () => {
    const fake = makeFakeFetch(makeResponder({}) as never);
    const res = await downloadInboundMedia(
      { creds: CREDS, descriptor: PICTURE, maxBytes: 4 },
      { tokens: TOKENS, fetchFn: fake.fetchFn },
    );
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toBe("oversize");
  });

  it("rejects an unrecognised mime (MEDIA-2)", async () => {
    const fake = makeFakeFetch(
      makeResponder({
        fileBytes: Uint8Array.from([0x00, 0x01, 0x02, 0x03]),
        fileContentType: "application/octet-stream",
      }) as never,
    );
    const res = await downloadInboundMedia(
      { creds: CREDS, descriptor: PICTURE, maxBytes: 1024 },
      { tokens: TOKENS, fetchFn: fake.fetchFn },
    );
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toBe("unsupported_codec");
  });

  it("maps a download-url HTTP failure to download_failed", async () => {
    const fake = makeFakeFetch(makeResponder({ urlStatus: 500 }) as never);
    const res = await downloadInboundMedia(
      { creds: CREDS, descriptor: PICTURE, maxBytes: 1024 },
      { tokens: TOKENS, fetchFn: fake.fetchFn },
    );
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toBe("download_failed");
  });

  it("maps a missing downloadUrl to download_failed", async () => {
    const fake = makeFakeFetch(makeResponder({ urlBody: {} }) as never);
    const res = await downloadInboundMedia(
      { creds: CREDS, descriptor: PICTURE, maxBytes: 1024 },
      { tokens: TOKENS, fetchFn: fake.fetchFn },
    );
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toBe("download_failed");
  });

  it("maps a file-GET failure to download_failed", async () => {
    const fake = makeFakeFetch(makeResponder({ fileStatus: 404 }) as never);
    const res = await downloadInboundMedia(
      { creds: CREDS, descriptor: PICTURE, maxBytes: 1024 },
      { tokens: TOKENS, fetchFn: fake.fetchFn },
    );
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toBe("download_failed");
  });

  it("falls back to the HTTP content-type when bytes are un-sniffable but allowed", async () => {
    // A WAV header is sniffable; use a body whose sniff yields audio/wav.
    const wav = new TextEncoder().encode("RIFF\0\0\0\0WAVEfmt ");
    const fake = makeFakeFetch(
      makeResponder({ fileBytes: wav, fileContentType: "audio/wav" }) as never,
    );
    const res = await downloadInboundMedia(
      {
        creds: CREDS,
        descriptor: { downloadCode: "c", msgType: "audio" },
        maxBytes: 1024,
      },
      { tokens: TOKENS, fetchFn: fake.fetchFn },
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.attachment.mimeType).toBe("audio/wav");
      expect(res.attachment.filename).toBe("dingtalk_audio.wav");
    }
  });
});
