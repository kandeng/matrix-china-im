/**
 * Media / MXC helpers (AMSS MEDIA-*, design.md F.1). Pure logic only: magic-byte
 * mime sniffing, size/mime gating, msgtype mapping, MXC parsing, transcode
 * decisions, caption-coalescing windows, and clean-rejection notices.
 *
 * The I/O steps (prompt fetch, ffmpeg transcode, MXC upload/download) live in the
 * appservice/runtime layer and *consume* these decisions, so the Rust core can
 * mirror the same rules natively (parity enforced by the conformance suite).
 */

/**
 * Canonical F.3 media-failure codes (design.md F.3 / acceptance #11). Surfaced in
 * an `m.notice` placeholder carrying the `im.matrix_china.media_error` field.
 */
export type MediaFailureCode =
  | "expired"
  | "download_failed"
  | "corrupt"
  | "unsupported_codec"
  | "oversize"
  | "transcode_failed"
  | "upload_failed";

export interface MediaConfig {
  /** MEDIA-1 / CAP-2 hard size cap, in bytes. */
  maxBytes: number;
  /** MEDIA-2 allow-list of effective (sniffed) mimetypes. */
  allowedMimes: string[];
  /** MEDIA-6: caption (text) arriving this long after media coalesces into it. */
  mediaCaptionWindowMs: number;
  /** MEDIA-6: media arriving this long after text coalesces into it. */
  textMediaWindowMs: number;
}

export const DEFAULT_MEDIA_CONFIG: MediaConfig = {
  maxBytes: 25 * 1024 * 1024,
  allowedMimes: [
    "image/jpeg",
    "image/png",
    "image/gif",
    "image/webp",
    "video/mp4",
    "video/quicktime",
    "video/webm",
    "audio/ogg",
    "audio/mpeg",
    "audio/wav",
    "audio/x-silk",
    "application/pdf",
  ],
  mediaCaptionWindowMs: 5000,
  textMediaWindowMs: 1500,
};

function startsWith(b: Uint8Array, seq: number[], off = 0): boolean {
  if (b.length < off + seq.length) return false;
  for (let i = 0; i < seq.length; i++) if (b[off + i] !== seq[i]) return false;
  return true;
}

function ascii(s: string): number[] {
  const out: number[] = [];
  for (let i = 0; i < s.length; i++) out.push(s.charCodeAt(i));
  return out;
}

/**
 * MEDIA-2: determine the effective mimetype by magic-byte sniffing, never by the
 * remote-supplied extension/claim. Returns null when unrecognised.
 */
export function sniffMimeType(bytes: Uint8Array): string | null {
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (startsWith(bytes, ascii("GIF87a")) || startsWith(bytes, ascii("GIF89a"))) return "image/gif";
  if (startsWith(bytes, ascii("RIFF")) && startsWith(bytes, ascii("WEBP"), 8)) return "image/webp";
  if (startsWith(bytes, ascii("RIFF")) && startsWith(bytes, ascii("WAVE"), 8)) return "audio/wav";
  if (startsWith(bytes, ascii("OggS"))) return "audio/ogg";
  if (startsWith(bytes, ascii("ID3"))) return "audio/mpeg";
  if (startsWith(bytes, ascii("#!SILK")) || startsWith(bytes, [0xff, 0xf6])) return "audio/x-silk";
  if (startsWith(bytes, ascii("%PDF"))) return "application/pdf";
  if (startsWith(bytes, [0x1a, 0x45, 0xdf, 0xa3])) return "video/webm";
  if (startsWith(bytes, ascii("ftyp"), 4)) {
    const brand = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]);
    return brand === "qt  " ? "video/quicktime" : "video/mp4";
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0) return "audio/mpeg";
  return null;
}

export type MediaMsgType = "m.image" | "m.video" | "m.audio" | "m.file";

/** MEDIA-4: map an effective mimetype to its Matrix msgtype. */
export function msgTypeForMime(mime: string): MediaMsgType {
  if (mime.startsWith("image/")) return "m.image";
  if (mime.startsWith("video/")) return "m.video";
  if (mime.startsWith("audio/")) return "m.audio";
  return "m.file";
}

export type MediaGate = { ok: true } | { ok: false; error: MediaFailureCode };

/** MEDIA-1 / CAP-2: hard size cap. */
export function checkMediaSize(size: number, cfg: Partial<MediaConfig> = {}): MediaGate {
  const max = { ...DEFAULT_MEDIA_CONFIG, ...cfg }.maxBytes;
  return size <= max ? { ok: true } : { ok: false, error: "oversize" };
}

/** MEDIA-2: reject a disallowed (or unrecognised) mimetype cleanly. */
export function checkMimeAllowed(mime: string | null, cfg: Partial<MediaConfig> = {}): MediaGate {
  const allowed = { ...DEFAULT_MEDIA_CONFIG, ...cfg }.allowedMimes;
  if (mime === null || !allowed.includes(mime)) return { ok: false, error: "unsupported_codec" };
  return { ok: true };
}

export interface Mxc {
  serverName: string;
  mediaId: string;
}

const MXC_RE = /^mxc:\/\/([^/]+)\/([^/]+)$/;

/** Parse/validate an `mxc://server/media-id` URI (MEDIA-4/8/9). Null when malformed. */
export function parseMxc(uri: string): Mxc | null {
  const m = MXC_RE.exec(uri);
  if (!m) return null;
  return { serverName: m[1], mediaId: m[2] };
}

export function isValidMxc(uri: string): boolean {
  return parseMxc(uri) !== null;
}

export function buildMxc(serverName: string, mediaId: string): string {
  return `mxc://${serverName}/${mediaId}`;
}

export interface TranscodeDecision {
  /** True when a codec conversion is required (e.g. SILK -> Opus/OGG). */
  needed: boolean;
  targetMime?: string;
  targetMsgType: MediaMsgType;
  /** True when a thumbnail should be generated (video). */
  thumbnail?: boolean;
}

/** MEDIA-3: decide the Matrix-friendly transcode/thumbnail action for a mime. */
export function transcodeDecision(mime: string): TranscodeDecision {
  switch (mime) {
    case "audio/x-silk":
      return { needed: true, targetMime: "audio/ogg", targetMsgType: "m.audio" };
    case "video/mp4":
    case "video/quicktime":
    case "video/webm":
      return { needed: false, targetMsgType: "m.video", thumbnail: true };
    default:
      return { needed: false, targetMsgType: msgTypeForMime(mime) };
  }
}

export type CoalesceDecision =
  | { coalesce: true; into: "media" | "text" }
  | { coalesce: false };

/**
 * MEDIA-6: caption coalescing. A text caption within `mediaCaptionWindowMs` of a
 * media item folds into that media event's body; a media item within
 * `textMediaWindowMs` after a text message folds into that text event.
 */
export function coalesceCaption(
  arrivalKind: "text" | "media",
  priorKind: "text" | "media",
  deltaMs: number,
  cfg: Partial<MediaConfig> = {},
): CoalesceDecision {
  const c = { ...DEFAULT_MEDIA_CONFIG, ...cfg };
  if (deltaMs < 0) return { coalesce: false };
  if (priorKind === "media" && arrivalKind === "text" && deltaMs <= c.mediaCaptionWindowMs)
    return { coalesce: true, into: "media" };
  if (priorKind === "text" && arrivalKind === "media" && deltaMs <= c.textMediaWindowMs)
    return { coalesce: true, into: "text" };
  return { coalesce: false };
}

export interface MediaInfo {
  mimetype: string;
  size: number;
  w?: number;
  h?: number;
  duration?: number;
  thumbnail_url?: string;
}

export interface MediaEventContent {
  msgtype: MediaMsgType;
  body: string;
  url: string;
  info: MediaInfo;
}

/**
 * Build the `info` object. MEDIA-7: a thumbnail-generation failure is skip-only —
 * pass `thumbnailMxc` as null/undefined and `thumbnail_url` is omitted entirely,
 * never rejecting the attachment.
 */
export function buildMediaInfo(
  mime: string,
  size: number,
  dims: { w?: number; h?: number; duration?: number } = {},
  thumbnailMxc?: string | null,
): MediaInfo {
  const info: MediaInfo = { mimetype: mime, size };
  if (dims.w !== undefined) info.w = dims.w;
  if (dims.h !== undefined) info.h = dims.h;
  if (dims.duration !== undefined) info.duration = dims.duration;
  if (thumbnailMxc) info.thumbnail_url = thumbnailMxc;
  return info;
}

/** MEDIA-4: the emitted event content for an uploaded MXC object. */
export function buildMediaEventContent(
  mxc: string,
  filename: string,
  info: MediaInfo,
): MediaEventContent {
  return { msgtype: msgTypeForMime(info.mimetype), body: filename, url: mxc, info };
}

const HUMAN: Record<MediaFailureCode, string> = {
  expired: "media link expired before it could be fetched",
  download_failed: "could not be downloaded",
  corrupt: "was corrupt and could not be decoded",
  unsupported_codec: "unsupported media type",
  oversize: "too large to bridge",
  transcode_failed: "could not be converted",
  upload_failed: "could not be uploaded",
};

/** The F.3 machine-readable error field (`im.matrix_china.media_error`). */
export interface MediaErrorField {
  code: MediaFailureCode;
  remoteMessageId?: string;
  sizeBytes?: number;
  limitBytes?: number;
}

export interface MediaFailureNotice {
  msgtype: "m.notice";
  body: string;
  "im.matrix_china.media_error": MediaErrorField;
}

export interface MediaFailureNoticeOptions {
  filename?: string;
  remoteMessageId?: string;
  sizeBytes?: number;
  limitBytes?: number;
}

/**
 * MEDIA-1 / MEDIA-9 / F.3: reject cleanly. Produces an `m.notice` placeholder
 * (NOTICE-1) carrying the `im.matrix_china.media_error{code,...}` field so the
 * conversation is never left in a partial state and DSH-Movie ignores it.
 */
export function buildMediaFailureNotice(
  code: MediaFailureCode,
  opts: MediaFailureNoticeOptions = {},
): MediaFailureNotice {
  const subject = opts.filename ? `${opts.filename}: ` : "";
  const field: MediaErrorField = { code };
  if (opts.remoteMessageId !== undefined) field.remoteMessageId = opts.remoteMessageId;
  if (opts.sizeBytes !== undefined) field.sizeBytes = opts.sizeBytes;
  if (opts.limitBytes !== undefined) field.limitBytes = opts.limitBytes;
  return {
    msgtype: "m.notice",
    body: `${subject}${HUMAN[code]}`,
    "im.matrix_china.media_error": field,
  };
}
