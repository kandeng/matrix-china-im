/**
 * WeCom native WS reply media (pure).
 *
 * Ported from openclaw-china `extensions/wecom/src/ws-media.ts` (MIT, version
 * 2026.3.9-1); see /THIRD_PARTY_NOTICES.txt and /vendor/UPSTREAM.md.
 *
 * Thin-adapter change (DESIGN.md Part D.2/F): upstream built a native reply
 * image item by reading a *local file path* through `@openclaw-china/shared`'s
 * `readMediaFromLocal` (a STRIP-set dependency). In this bridge outbound media
 * arrives already-decoded as core `MediaAttachment` bytes, so the builder takes
 * the bytes directly and sniffs the effective mime via @matrix-china-im/core
 * (AMSS MEDIA-2) instead of trusting a path extension. The native-image
 * constraints (10 MB cap, JPEG/PNG only, base64 + md5) are preserved verbatim.
 *
 * `WecomReplyMsgItem` lives in ./types.js (imported, NOT re-exported, so
 * `export *` in index.ts does not collide).
 */
import crypto from "node:crypto";

import { sniffMimeType } from "@matrix-china-im/core";
import type { WecomReplyMsgItem } from "./types.js";
import type { Logger } from "./logger.js";

/** Hard cap for a native inline reply image (10 MB). */
export const WECOM_NATIVE_IMAGE_MAX_BYTES = 10 * 1024 * 1024;
/** Maximum number of `msg_item` entries a single stream reply may carry. */
export const WECOM_REPLY_MSG_ITEM_LIMIT = 10;

/** Mime types accepted for a native inline reply image. */
const WECOM_NATIVE_IMAGE_MIME_TYPES = new Set(["image/jpeg", "image/png"]);

/**
 * Build a native inline reply image item (`{msgtype:"image", image:{base64,md5}}`)
 * from decoded bytes, or null when the payload is empty, oversized, or not a
 * JPEG/PNG image. The effective mime is sniffed from the bytes (never trusted
 * from the claim) per AMSS MEDIA-2; the claimed mime is only a fallback.
 */
export function buildWecomNativeImageItem(params: {
  data: Uint8Array;
  filename?: string;
  mimeType?: string;
  log?: Logger;
}): WecomReplyMsgItem | null {
  const data = params.data;
  if (!data || data.byteLength === 0) return null;

  if (data.byteLength > WECOM_NATIVE_IMAGE_MAX_BYTES) {
    params.log?.debug(
      `wecom native ws image oversized (${data.byteLength} > ${WECOM_NATIVE_IMAGE_MAX_BYTES})`,
    );
    return null;
  }

  const claimed = String(params.mimeType ?? "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  const mime = sniffMimeType(data) ?? claimed;
  if (!WECOM_NATIVE_IMAGE_MIME_TYPES.has(mime)) {
    params.log?.debug(`wecom native ws image unsupported mime: ${mime || "unknown"}`);
    return null;
  }

  const buffer = Buffer.from(data);
  return {
    msgtype: "image",
    image: {
      base64: buffer.toString("base64"),
      md5: crypto.createHash("md5").update(buffer).digest("hex"),
    },
  };
}
