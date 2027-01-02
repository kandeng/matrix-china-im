/**
 * DingTalk outbound media: classification, upload, and send.
 *
 * Ported from openclaw-china `extensions/dingtalk/src/media.ts` (MIT, version
 * 2026.3.9-1) — the *sending* half (`detectMediaType*`, `getMsgKeyForMediaType`,
 * `buildMediaMsgParam`, `uploadMediaDingtalk`, `sendMediaDingtalk`). The
 * *receiving* half was already ported to ./inbound-media.js in Batch 2. See
 * /THIRD_PARTY_NOTICES.txt and /vendor/UPSTREAM.md.
 *
 * Thin-adapter change (design.md Part F): the size/type gate is delegated to
 * @matrix-china-im/core (AMSS MEDIA-1/MEDIA-2). Upstream trusted the caller's
 * claimed type; here `resolveOutboundMediaType` sniffs the effective mime from the
 * bytes and enforces the hard cap via core `checkMediaSize`/`sniffMimeType`, so a
 * mislabelled or oversize attachment is rejected cleanly before any upload.
 *
 * In this bridge the adapter's `send(OutboundMessage)` hands us already-decoded
 * `MediaAttachment` bytes (fetched from MXC upstream), so the URL/local-path
 * download branch of upstream `sendMediaDingtalk` is not needed here; the
 * injectable downloader for *inbound* bytes lives in the Batch 4 adapter.
 */
import {
  checkMediaSize,
  sniffMimeType,
  type MediaAttachment,
  type MediaFailureCode,
} from "@matrix-china-im/core";
import {
  DINGTALK_API_BASE,
  DINGTALK_OAPI_BASE,
  fetchWithTimeout,
  readJsonBody,
  REQUEST_TIMEOUT,
  UPLOAD_TIMEOUT,
  type FetchFn,
} from "./http.js";
import type { TokenManager } from "./token.js";
import type { DingtalkCredentials } from "./config.js";
import type { DingtalkSendResult } from "./types.js";
import { extname } from "node:path";

/** DingTalk media upload/send type. */
export type DingtalkMediaType = "image" | "voice" | "video" | "file";

/** Result of a successful media upload. */
export interface UploadMediaResult {
  mediaId: string;
  type: DingtalkMediaType;
}

export interface MediaDeps {
  tokens: TokenManager;
  fetchFn?: FetchFn | undefined;
  now?: (() => number) | undefined;
}

const IMAGE_EXT = [".jpg", ".jpeg", ".png", ".gif", ".bmp", ".webp"];
const AUDIO_EXT = [".mp3", ".wav", ".amr", ".opus", ".ogg"];
const VIDEO_EXT = [".mp4", ".mov", ".avi", ".mkv"];

/** Detect the DingTalk media type from a file-name extension. */
export function detectMediaType(fileName: string): DingtalkMediaType {
  const ext = extname(fileName).toLowerCase();
  if (IMAGE_EXT.includes(ext)) return "image";
  if (AUDIO_EXT.includes(ext)) return "voice";
  if (VIDEO_EXT.includes(ext)) return "video";
  return "file";
}

/** Detect the DingTalk media type from an HTTP Content-Type header. */
export function detectMediaTypeFromContentType(
  contentType: string | null,
): DingtalkMediaType {
  if (!contentType) return "file";
  const mime = contentType.split(";")[0].trim().toLowerCase();
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("audio/")) return "voice";
  if (mime.startsWith("video/")) return "video";
  return "file";
}

/** Map a (sniffed or claimed) mime to the DingTalk media type. */
export function mediaTypeForMime(mime: string): DingtalkMediaType {
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("audio/")) return "voice";
  if (mime.startsWith("video/")) return "video";
  return "file";
}

const MIME_TO_EXT: Record<string, string> = {
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "image/bmp": ".bmp",
  "audio/mpeg": ".mp3",
  "audio/wav": ".wav",
  "audio/ogg": ".ogg",
  "audio/amr": ".amr",
  "video/mp4": ".mp4",
  "video/quicktime": ".mov",
  "video/x-msvideo": ".avi",
};

/** Infer a file extension (with dot) from a Content-Type, or "" when unknown. */
export function getExtensionFromContentType(
  contentType: string | null,
): string {
  if (!contentType) return "";
  const mime = contentType.split(";")[0].trim().toLowerCase();
  return MIME_TO_EXT[mime] ?? "";
}

/** The DingTalk `msgKey` for a media type. */
export function getMsgKeyForMediaType(mediaType: DingtalkMediaType): string {
  switch (mediaType) {
    case "image":
      return "sampleImageMsg";
    case "voice":
      return "sampleAudio";
    case "video":
      return "sampleVideo";
    case "file":
    default:
      return "sampleFile";
  }
}

/** Build the JSON-encoded `msgParam` for a media message. */
export function buildMediaMsgParam(
  mediaId: string,
  mediaType: DingtalkMediaType,
  fileName?: string,
): string {
  switch (mediaType) {
    case "image":
      return JSON.stringify({ photoURL: mediaId });
    case "voice":
      return JSON.stringify({ mediaId, duration: "1000" });
    case "video":
      return JSON.stringify({
        videoMediaId: mediaId,
        videoType: "mp4",
        duration: "1000",
      });
    case "file":
    default:
      return JSON.stringify({
        mediaId,
        fileName: fileName ?? "file",
        fileType: "file",
      });
  }
}

/** Outcome of the pure outbound-media gate. */
export type OutboundMediaGate =
  | { ok: true; mediaType: DingtalkMediaType; mime: string; size: number }
  | { ok: false; error: MediaFailureCode };

/**
 * Gate + classify an outbound attachment using core rules (AMSS MEDIA-1/MEDIA-2):
 * enforce the hard size cap, sniff the effective mime (never trust the claim),
 * and map it to the DingTalk media type. Pure and offline-testable.
 */
export function resolveOutboundMediaType(
  attachment: MediaAttachment,
  maxBytes: number,
): OutboundMediaGate {
  const size = attachment.data.byteLength;
  const sizeGate = checkMediaSize(size, { maxBytes });
  if (!sizeGate.ok) return { ok: false, error: sizeGate.error };
  const mime = sniffMimeType(attachment.data) ?? attachment.mimeType;
  return { ok: true, mediaType: mediaTypeForMime(mime), mime, size };
}

export interface UploadMediaParams {
  creds: DingtalkCredentials;
  media: Uint8Array;
  fileName: string;
  mediaType: DingtalkMediaType;
}

/**
 * Upload media bytes to DingTalk storage (`/media/upload`) and return its
 * `media_id`. The OAuth token travels in the query string, so no URL is ever
 * surfaced in an error message (see ./http.js).
 */
export async function uploadMediaDingtalk(
  params: UploadMediaParams,
  deps: MediaDeps,
): Promise<UploadMediaResult> {
  const { creds, media, fileName, mediaType } = params;
  if (!creds.clientId || !creds.clientSecret) {
    throw new Error(
      "DingTalk credentials not configured (clientId, clientSecret required)",
    );
  }

  const accessToken = await deps.tokens.getAccessToken(
    creds.clientId,
    creds.clientSecret,
  );

  const formData = new FormData();
  const blob = new Blob([media as BlobPart], { type: "application/octet-stream" });
  formData.append("media", blob, fileName);
  formData.append("type", mediaType);

  const resp = await fetchWithTimeout(
    `${DINGTALK_OAPI_BASE}/media/upload?access_token=${accessToken}&type=${mediaType}`,
    { method: "POST", body: formData },
    { fetchFn: deps.fetchFn, timeoutMs: UPLOAD_TIMEOUT },
  );

  if (!resp.ok) {
    const errorText = await resp.text();
    throw new Error(`DingTalk media upload failed: HTTP ${resp.status} - ${errorText}`);
  }

  const data = await readJsonBody<{
    errcode?: number;
    errmsg?: string;
    media_id?: string;
  }>(resp);

  if (data.errcode && data.errcode !== 0) {
    throw new Error(
      `DingTalk media upload failed: ${data.errmsg ?? "unknown error"} (code: ${data.errcode})`,
    );
  }
  if (!data.media_id) {
    throw new Error("DingTalk media upload failed: no media_id returned");
  }

  return { mediaId: data.media_id, type: mediaType };
}

export interface SendMediaParams {
  creds: DingtalkCredentials;
  to: string;
  chatType: "direct" | "group";
  attachment: MediaAttachment;
  /** Hard size cap in bytes (from config `maxMediaBytes`). */
  maxBytes: number;
}

/**
 * Upload then send a single media attachment. Rejects cleanly (throws with the
 * core failure code in the message) when the attachment is oversize, so the
 * caller can emit an F.3 media-failure notice instead of a partial send.
 */
export async function sendMediaDingtalk(
  params: SendMediaParams,
  deps: MediaDeps,
): Promise<DingtalkSendResult> {
  const { creds, to, chatType, attachment, maxBytes } = params;
  const now = deps.now ?? ((): number => Date.now());

  if (!creds.clientId || !creds.clientSecret) {
    throw new Error(
      "DingTalk credentials not configured (clientId, clientSecret required)",
    );
  }
  if (!to) {
    throw new Error("DingTalk send target ('to') must be a non-empty id");
  }

  const gate = resolveOutboundMediaType(attachment, maxBytes);
  if (!gate.ok) {
    const err = new Error(
      `DingTalk media rejected: ${gate.error} (${attachment.filename})`,
    );
    err.name = "MediaRejectedError";
    throw err;
  }

  const fileName = attachment.filename || "file";
  const upload = await uploadMediaDingtalk(
    { creds, media: attachment.data, fileName, mediaType: gate.mediaType },
    deps,
  );

  const accessToken = await deps.tokens.getAccessToken(
    creds.clientId,
    creds.clientSecret,
  );

  const isGroup = chatType === "group";
  const url = isGroup
    ? `${DINGTALK_API_BASE}/v1.0/robot/groupMessages/send`
    : `${DINGTALK_API_BASE}/v1.0/robot/oToMessages/batchSend`;

  const body: Record<string, unknown> = {
    robotCode: creds.clientId,
    msgKey: getMsgKeyForMediaType(gate.mediaType),
    msgParam: buildMediaMsgParam(upload.mediaId, gate.mediaType, fileName),
  };
  if (isGroup) body.openConversationId = to;
  else body.userIds = [to];

  const resp = await fetchWithTimeout(
    url,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-acs-dingtalk-access-token": accessToken,
      },
      body: JSON.stringify(body),
    },
    { fetchFn: deps.fetchFn, timeoutMs: REQUEST_TIMEOUT },
  );

  if (!resp.ok) {
    const errorText = await resp.text();
    throw new Error(
      `DingTalk ${isGroup ? "group" : "direct"} media send failed: HTTP ${resp.status} - ${errorText}`,
    );
  }

  const data = await readJsonBody<{ processQueryKey?: string }>(resp);
  const prefix = isGroup ? "gm_media" : "dm_media";
  return {
    messageId: data.processQueryKey ?? `${prefix}_${now()}`,
    conversationId: to,
  };
}
