import crypto from "node:crypto";

import { describe, it, expect } from "vitest";

import {
  downloadInboundMedia,
  type InboundDownloadTransport,
} from "../src/inbound-download.js";
import type { WecomInboundMediaDescriptor } from "../src/types.js";

/** A 32-byte UTF-8 AES key (accepted directly by `decryptWecomMedia`). */
const KEY_STR = "0123456789abcdef0123456789abcdef";
const KEY_BUF = Buffer.from(KEY_STR, "utf8");

/** PNG magic bytes + a little payload. */
const PNG_PLAIN = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02, 0x03,
  0x04, 0x05, 0x06, 0x07,
]);

/** AES-256-CBC encrypt with PKCS#7 (block 32), IV = key[0..16) — WeCom media. */
function encryptMedia(plaintext: Buffer, key: Buffer): Buffer {
  const iv = key.subarray(0, 16);
  const mod = plaintext.length % 32;
  const pad = mod === 0 ? 32 : 32 - mod;
  const padded = Buffer.concat([plaintext, Buffer.alloc(pad, pad)]);
  const cipher = crypto.createCipheriv("aes-256-cbc", key, iv);
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(padded), cipher.final()]);
}

/** A transport stub returning a fixed download result (or throwing). */
function stubTransport(
  result: { buffer: Buffer; filename?: string } | Error,
): InboundDownloadTransport {
  return {
    async downloadFile(_url: string) {
      if (result instanceof Error) throw result;
      return result;
    },
  };
}

const IMAGE: WecomInboundMediaDescriptor = {
  msgType: "image",
  url: "https://files.example/a.png",
  aesKey: KEY_STR,
};

describe("downloadInboundMedia", () => {
  it("downloads, decrypts, and gates a PNG into a MediaAttachment", async () => {
    const encrypted = encryptMedia(PNG_PLAIN, KEY_BUF);
    const res = await downloadInboundMedia(
      { descriptor: IMAGE, maxBytes: 1024 },
      { transport: stubTransport({ buffer: encrypted }) },
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.attachment.mimeType).toBe("image/png");
    // No descriptor fileName -> synthesized from msgType + mime extension.
    expect(res.attachment.filename).toBe("wecom_image.png");
    expect(Buffer.from(res.attachment.data).equals(PNG_PLAIN)).toBe(true);
  });

  it("prefers the descriptor fileName over the remote name", async () => {
    const encrypted = encryptMedia(PNG_PLAIN, KEY_BUF);
    const res = await downloadInboundMedia(
      { descriptor: { ...IMAGE, fileName: "holiday.png" }, maxBytes: 1024 },
      {
        transport: stubTransport({
          buffer: encrypted,
          filename: "from-url.png",
        }),
      },
    );
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.attachment.filename).toBe("holiday.png");
  });

  it("falls back to the remote (transport) filename", async () => {
    const encrypted = encryptMedia(PNG_PLAIN, KEY_BUF);
    const res = await downloadInboundMedia(
      { descriptor: IMAGE, maxBytes: 1024 },
      {
        transport: stubTransport({ buffer: encrypted, filename: "remote.png" }),
      },
    );
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.attachment.filename).toBe("remote.png");
  });

  it("uses the fallbackAesKey when the descriptor carries none (webhook)", async () => {
    const encrypted = encryptMedia(PNG_PLAIN, KEY_BUF);
    const descriptor: WecomInboundMediaDescriptor = {
      msgType: "image",
      url: "https://files.example/a.png",
    };
    const res = await downloadInboundMedia(
      { descriptor, maxBytes: 1024, fallbackAesKey: KEY_STR },
      { transport: stubTransport({ buffer: encrypted }) },
    );
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.attachment.mimeType).toBe("image/png");
  });

  it("treats the payload as plaintext when no key is available", async () => {
    const descriptor: WecomInboundMediaDescriptor = {
      msgType: "image",
      url: "https://files.example/a.png",
    };
    const res = await downloadInboundMedia(
      { descriptor, maxBytes: 1024 },
      { transport: stubTransport({ buffer: PNG_PLAIN }) },
    );
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.attachment.mimeType).toBe("image/png");
  });

  it("rejects an oversize download (MEDIA-1)", async () => {
    const encrypted = encryptMedia(PNG_PLAIN, KEY_BUF);
    const res = await downloadInboundMedia(
      { descriptor: IMAGE, maxBytes: 4 },
      { transport: stubTransport({ buffer: encrypted }) },
    );
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toBe("oversize");
  });

  it("rejects an unrecognised mime (MEDIA-2)", async () => {
    const junk = Buffer.from([0x00, 0x01, 0x02, 0x03, 0x04, 0x05]);
    const encrypted = encryptMedia(junk, KEY_BUF);
    const res = await downloadInboundMedia(
      { descriptor: IMAGE, maxBytes: 1024 },
      { transport: stubTransport({ buffer: encrypted }) },
    );
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toBe("unsupported_codec");
  });

  it("maps a transport failure to download_failed", async () => {
    const res = await downloadInboundMedia(
      { descriptor: IMAGE, maxBytes: 1024 },
      { transport: stubTransport(new Error("socket hang up")) },
    );
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error).toBe("download_failed");
      expect(res.filename).toBe("wecom_image");
    }
  });

  it("maps an empty buffer to download_failed", async () => {
    const res = await downloadInboundMedia(
      { descriptor: IMAGE, maxBytes: 1024 },
      { transport: stubTransport({ buffer: Buffer.alloc(0) }) },
    );
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toBe("download_failed");
  });

  it("maps a decryption failure (wrong key) to download_failed", async () => {
    const otherKey = Buffer.from("ffffffffffffffffffffffffffffffff", "utf8");
    const encrypted = encryptMedia(PNG_PLAIN, otherKey);
    const res = await downloadInboundMedia(
      { descriptor: IMAGE, maxBytes: 1024 },
      { transport: stubTransport({ buffer: encrypted }) },
    );
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toBe("download_failed");
  });
});
