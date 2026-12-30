/**
 * WeCom inbound media download + decrypt.
 *
 * Ports the download half of openclaw-china `extensions/wecom/src/bot.ts`
 * `processMediaInMessage` + `ws-gateway.ts` `downloadWecomWsMedia` (MIT, version
 * 2026.3.9-1); see /THIRD_PARTY_NOTICES.txt and /vendor/UPSTREAM.md. Three
 * deliberate thin-adapter changes (DESIGN.md F):
 *   1. The raw (still-encrypted) bytes are fetched via the transport's
 *      `downloadFile(url)` and decrypted HERE with the ported `decryptWecomMedia`
 *      (./crypto.js) rather than by the SDK, so WS and webhook modes share one
 *      tested decryption path.
 *   2. Bytes are returned in memory as a core `MediaAttachment` (the appservice
 *      uploads them straight to MXC — no bridge-local temp archive).
 *   3. Size/type gating is delegated to @matrix-china-im/core (AMSS MEDIA-1/2):
 *      the hard cap via `checkMediaSize`, the effective mime via magic-byte
 *      `sniffMimeType`, and an unrecognised/disallowed mime via
 *      `checkMimeAllowed`. A failure yields a clean `MediaFailureCode` the adapter
 *      turns into an F.3 notice, so the text part of the message always survives.
 *
 * The transport is injected so the whole path is offline-testable. NEVER throws:
 * transport/decrypt/rejection faults are mapped to a `MediaFailureCode`.
 */
import {
  checkMediaSize,
  checkMimeAllowed,
  sniffMimeType,
  type MediaAttachment,
  type MediaFailureCode,
} from "@matrix-china-im/core";
import type { WecomInboundMediaDescriptor } from "./types.js";
import { decryptWecomMedia } from "./crypto.js";
import type { Logger } from "./logger.js";

/** Outcome of an inbound media download. */
export type InboundMediaResult =
  | { ok: true; attachment: MediaAttachment }
  | { ok: false; error: MediaFailureCode; filename?: string };

/** The raw-download seam of the transport (kept minimal for injection). */
export interface InboundDownloadTransport {
  downloadFile(url: string): Promise<{ buffer: Buffer; filename?: string }>;
}

export interface InboundDownloadParams {
  descriptor: WecomInboundMediaDescriptor;
  /** Hard size cap in bytes (config `maxMediaBytes`). */
  maxBytes: number;
  /**
   * Fallback AES key used when the descriptor carries no per-message `aesKey`
   * (webhook mode: the account `encodingAESKey`). WS mode always has a per-message
   * key, so this is normally undefined there.
   */
  fallbackAesKey?: string;
}

export interface InboundDownloadDeps {
  transport: InboundDownloadTransport;
  log?: Logger | undefined;
}

/** Small mime -> file-extension map for synthesizing a name when none is given. */
const MIME_EXT: Record<string, string> = {
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "audio/wav": ".wav",
  "audio/ogg": ".ogg",
  "audio/mpeg": ".mp3",
  "audio/x-silk": ".silk",
  "audio/amr": ".amr",
  "video/mp4": ".mp4",
  "video/webm": ".webm",
  "application/pdf": ".pdf",
};

function extForMime(mime: string | null): string {
  if (mime && MIME_EXT[mime]) return MIME_EXT[mime];
  return "";
}

/** Derive a filename: prefer the descriptor's name, else synthesize one. */
function resolveFilename(
  descriptor: WecomInboundMediaDescriptor,
  mime: string | null,
): string {
  const given = descriptor.fileName?.trim();
  if (given && given.length > 0) return given;
  return `wecom_${descriptor.msgType}${extForMime(mime)}`;
}

/**
 * Download + AES-decrypt a WeCom media descriptor and gate the bytes into a core
 * `MediaAttachment`.
 *
 * Flow: transport `downloadFile(url)` (raw) -> `decryptWecomMedia` (when a key is
 * available) -> `checkMediaSize` -> `sniffMimeType` -> `checkMimeAllowed`. Never
 * throws: every fault maps to a `MediaFailureCode` (`download_failed`,
 * `oversize`, `unsupported_codec`) so the caller degrades gracefully (F.3).
 */
export async function downloadInboundMedia(
  params: InboundDownloadParams,
  deps: InboundDownloadDeps,
): Promise<InboundMediaResult> {
  const { descriptor, maxBytes } = params;
  const log = deps.log;
  const filename = resolveFilename(descriptor, null);

  try {
    const downloaded = await deps.transport.downloadFile(descriptor.url);
    const encrypted = downloaded?.buffer;
    if (!encrypted || encrypted.length === 0) {
      log?.warn("inbound media: transport returned an empty buffer");
      return { ok: false, error: "download_failed", filename };
    }

    // Decrypt with the per-message aesKey (WS) or the account key (webhook). When
    // neither is present the payload is treated as already-plaintext.
    const aesKey = (descriptor.aesKey ?? params.fallbackAesKey ?? "").trim();
    let bytes: Buffer;
    if (aesKey.length > 0) {
      bytes = decryptWecomMedia({
        encryptedBuffer: encrypted,
        decryptionKey: aesKey,
      });
    } else {
      bytes = encrypted;
    }
    const data = new Uint8Array(bytes);

    // MEDIA-1: hard size cap (on the actual decrypted byte length, not a claim).
    const sizeGate = checkMediaSize(data.byteLength, { maxBytes });
    if (!sizeGate.ok) {
      return { ok: false, error: sizeGate.error, filename };
    }

    // MEDIA-2: effective mime by magic bytes (never trusting a claimed type).
    const mime = sniffMimeType(data);
    const mimeGate = checkMimeAllowed(mime);
    if (!mimeGate.ok) {
      return { ok: false, error: mimeGate.error, filename };
    }

    // Filename priority: the message-supplied name (descriptor) wins, then the
    // transport/URL-derived name, then a synthesized `wecom_<type><ext>`.
    const given = descriptor.fileName?.trim();
    const remoteName = downloaded.filename?.trim();
    const resolved =
      given && given.length > 0
        ? given
        : remoteName && remoteName.length > 0
          ? remoteName
          : resolveFilename(descriptor, mime);

    return {
      ok: true,
      attachment: {
        mimeType: mime as string,
        filename: resolved,
        data,
      },
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log?.warn(`inbound media download failed: ${message}`);
    return { ok: false, error: "download_failed", filename };
  }
}
