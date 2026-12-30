import crypto from "node:crypto";

import { describe, expect, it } from "vitest";

import {
  WECOM_NATIVE_IMAGE_MAX_BYTES,
  WECOM_REPLY_MSG_ITEM_LIMIT,
  buildWecomNativeImageItem,
} from "../src/ws-media.js";

const PNG_BYTES = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const JPEG_BYTES = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 4, 5, 6]);
const GIF_BYTES = Uint8Array.from([...Buffer.from("GIF89a"), 7, 8, 9]);
const RANDOM_BYTES = Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]);

function expectedItem(data: Uint8Array): { msgtype: string; image: { base64: string; md5: string } } {
  const buffer = Buffer.from(data);
  return {
    msgtype: "image",
    image: {
      base64: buffer.toString("base64"),
      md5: crypto.createHash("md5").update(buffer).digest("hex"),
    },
  };
}

describe("ws-media constants", () => {
  it("exposes the native image cap and msg_item limit", () => {
    expect(WECOM_NATIVE_IMAGE_MAX_BYTES).toBe(10 * 1024 * 1024);
    expect(WECOM_REPLY_MSG_ITEM_LIMIT).toBe(10);
  });
});

describe("buildWecomNativeImageItem (AMSS MEDIA-2)", () => {
  it("builds a base64+md5 item from sniffed PNG bytes", () => {
    expect(buildWecomNativeImageItem({ data: PNG_BYTES })).toEqual(expectedItem(PNG_BYTES));
  });

  it("builds an item from sniffed JPEG bytes", () => {
    expect(buildWecomNativeImageItem({ data: JPEG_BYTES, filename: "p.jpg" })).toEqual(
      expectedItem(JPEG_BYTES),
    );
  });

  it("trusts the sniffed mime over a contradicting claim", () => {
    // GIF is sniffed and is NOT in the native JPEG/PNG set, despite the png claim.
    expect(buildWecomNativeImageItem({ data: GIF_BYTES, mimeType: "image/png" })).toBeNull();
  });

  it("falls back to the claimed mime only when sniffing fails", () => {
    expect(buildWecomNativeImageItem({ data: RANDOM_BYTES })).toBeNull();
    expect(buildWecomNativeImageItem({ data: RANDOM_BYTES, mimeType: "image/png" })).toEqual(
      expectedItem(RANDOM_BYTES),
    );
    expect(buildWecomNativeImageItem({ data: RANDOM_BYTES, mimeType: "image/gif" })).toBeNull();
  });

  it("returns null for empty input", () => {
    expect(buildWecomNativeImageItem({ data: new Uint8Array(0) })).toBeNull();
  });

  it("returns null for an oversized image", () => {
    const oversized = new Uint8Array(WECOM_NATIVE_IMAGE_MAX_BYTES + 1);
    // Copy a PNG signature so it would otherwise pass the mime gate.
    oversized.set(PNG_BYTES.subarray(0, 8), 0);
    expect(buildWecomNativeImageItem({ data: oversized })).toBeNull();
  });
});
