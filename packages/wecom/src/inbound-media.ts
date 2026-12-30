/**
 * Inbound media parsing (pure).
 *
 * Ported from openclaw-china `extensions/wecom/src/bot.ts`
 * `processMediaInMessage` (MIT, version 2026.3.9-1) — the *parsing* half only.
 * See /THIRD_PARTY_NOTICES.txt and /vendor/UPSTREAM.md.
 *
 * Everything here is side-effect free: it turns a raw WeCom message into media
 * *descriptors* (an encrypted `url` plus the per-message `aeskey`, type, and
 * suggested file name). The I/O step that downloads + AES-decrypts the bytes
 * lives in the adapter (Batch 4) behind an injectable downloader, and the
 * size/mime gating + failure notices are core's job (AMSS MEDIA-*). Keeping
 * parse separate from fetch makes the whole inbound path unit-testable offline
 * against recorded fixtures.
 *
 * AES-key fallback: a descriptor's `aesKey` is the per-message `aeskey` when
 * present. When absent (webhook mode), the adapter falls back to the account
 * `encodingAESKey`; that fallback is deliberately NOT applied here so the
 * descriptor stays a faithful mirror of the wire payload.
 */
import type {
  WecomInboundMessage,
  WecomInboundMediaDescriptor,
  WecomMediaPayload,
} from "./types.js";

/** Default file names, mirroring upstream `processMediaInMessage`. */
const DEFAULT_IMAGE_NAME = "image.jpg";
const DEFAULT_FILE_NAME = "file.bin";
const DEFAULT_VOICE_NAME = "voice.amr";

/** Read the trimmed per-message `aeskey` from a media payload, if any. */
function readAesKey(payload: WecomMediaPayload | undefined): string | undefined {
  const key = payload?.aeskey?.trim();
  return key ? key : undefined;
}

/** Read the trimmed download `url` from a media payload, if any. */
function readUrl(payload: WecomMediaPayload | undefined): string {
  return String(payload?.url ?? "").trim();
}

/**
 * Build a descriptor for a single media payload, or null when it has no url.
 * `fileName` is taken from the payload for file messages, else the supplied
 * default (image/voice), else omitted (video).
 */
function describePayload(
  msgType: string,
  payload: WecomMediaPayload | undefined,
  defaultName?: string,
): WecomInboundMediaDescriptor | null {
  const url = readUrl(payload);
  if (!url) return null;
  const descriptor: WecomInboundMediaDescriptor = { msgType, url };
  const aesKey = readAesKey(payload);
  if (aesKey !== undefined) descriptor.aesKey = aesKey;
  const fileName = String(payload?.filename ?? "").trim() || defaultName;
  if (fileName) descriptor.fileName = fileName;
  return descriptor;
}

/**
 * Describe a single top-level media message (image/file/voice/video). Returns
 * null for non-media messages or when the payload lacks a url.
 */
export function extractMediaFromMessage(
  msg: WecomInboundMessage,
): WecomInboundMediaDescriptor | null {
  const msgtype = String(msg.msgtype ?? "").toLowerCase();
  switch (msgtype) {
    case "image":
      return describePayload("image", msg.image, DEFAULT_IMAGE_NAME);
    case "file":
      return describePayload("file", msg.file, DEFAULT_FILE_NAME);
    case "voice":
      return describePayload("voice", msg.voice, DEFAULT_VOICE_NAME);
    case "video":
      return describePayload("video", msg.video);
    default:
      return null;
  }
}

/**
 * Describe every inbound media item of a message, in source order, WITHOUT
 * downloading. `mixed` messages yield one descriptor per media sub-item
 * (image/file/voice/video); other media messages yield a single descriptor;
 * text/event/stream messages yield none.
 */
export function describeInboundMedia(
  msg: WecomInboundMessage,
): WecomInboundMediaDescriptor[] {
  const msgtype = String(msg.msgtype ?? "").toLowerCase();

  if (msgtype === "mixed") {
    const items = msg.mixed?.msg_item;
    if (!Array.isArray(items)) return [];
    const descriptors: WecomInboundMediaDescriptor[] = [];
    for (const item of items) {
      if (!item || typeof item !== "object") continue;
      const t = String(item.msgtype ?? "").toLowerCase();
      let descriptor: WecomInboundMediaDescriptor | null = null;
      if (t === "image") descriptor = describePayload("image", item.image, DEFAULT_IMAGE_NAME);
      else if (t === "file") descriptor = describePayload("file", item.file, DEFAULT_FILE_NAME);
      else if (t === "voice") descriptor = describePayload("voice", item.voice, DEFAULT_VOICE_NAME);
      else if (t === "video") descriptor = describePayload("video", item.video);
      if (descriptor) descriptors.push(descriptor);
    }
    return descriptors;
  }

  const single = extractMediaFromMessage(msg);
  return single ? [single] : [];
}
