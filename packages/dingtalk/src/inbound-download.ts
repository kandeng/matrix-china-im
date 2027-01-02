/**
 * DingTalk inbound media download.
 *
 * Ports the download half of openclaw-china `extensions/dingtalk/src/media.ts`
 * `downloadDingTalkFile` (MIT, version 2026.3.9-1); see /THIRD_PARTY_NOTICES.txt
 * and /vendor/UPSTREAM.md. Two deliberate thin-adapter changes (design.md F):
 *   1. Upstream wrote bytes to a temp file via `@openclaw-china/shared`; here we
 *      return the bytes in memory as a core `MediaAttachment` (the appservice
 *      uploads them straight to MXC — no bridge-local temp archive).
 *   2. Size/type gating is delegated to @matrix-china-im/core (AMSS MEDIA-1/2):
 *      the effective mime is magic-byte sniffed (never trusting the HTTP
 *      Content-Type), the hard cap is enforced via `checkMediaSize`, and an
 *      unrecognised/disallowed mime is rejected via `checkMimeAllowed`. A failure
 *      yields a clean `MediaFailureCode` the adapter turns into an F.3 notice,
 *      so the text part of the message always survives.
 *
 * `fetch` and the token manager are injected so the whole path is offline-testable.
 */
import {
  checkMediaSize,
  checkMimeAllowed,
  sniffMimeType,
  type MediaAttachment,
  type MediaFailureCode,
} from "@matrix-china-im/core";
import {
  DINGTALK_API_BASE,
  fetchWithTimeout,
  readJsonBody,
  REQUEST_TIMEOUT,
  UPLOAD_TIMEOUT,
  type FetchFn,
} from "./http.js";
import type { TokenManager } from "./token.js";
import type { DingtalkCredentials } from "./config.js";
import type { InboundMediaDescriptor } from "./inbound-media.js";
import { getExtensionFromContentType } from "./media.js";
import type { Logger } from "./logger.js";

/** Outcome of an inbound media download. */
export type InboundMediaResult =
  | { ok: true; attachment: MediaAttachment }
  | { ok: false; error: MediaFailureCode; filename?: string };

export interface InboundDownloadParams {
  creds: DingtalkCredentials;
  descriptor: InboundMediaDescriptor;
  /** Hard size cap in bytes (config `maxMediaBytes`). */
  maxBytes: number;
}

export interface InboundDownloadDeps {
  tokens: TokenManager;
  fetchFn?: FetchFn | undefined;
  log?: Logger | undefined;
}

/** Derive a filename: prefer the remote-supplied name, else synthesize one. */
function resolveFilename(
  descriptor: InboundMediaDescriptor,
  mime: string | null,
): string {
  if (descriptor.fileName && descriptor.fileName.length > 0) {
    return descriptor.fileName;
  }
  const ext = getExtensionFromContentType(mime);
  return `dingtalk_${descriptor.msgType}${ext}`;
}

/**
 * Exchange a `downloadCode` for bytes and gate them into a core `MediaAttachment`.
 *
 * Flow: POST `/v1.0/robot/messageFiles/download` `{downloadCode, robotCode}` ->
 * `downloadUrl`; GET `downloadUrl` -> bytes; sniff mime + enforce the size/mime
 * gates. Never throws: transport/rejection faults are mapped to a
 * `MediaFailureCode` so the caller can degrade gracefully (F.3).
 */
export async function downloadInboundMedia(
  params: InboundDownloadParams,
  deps: InboundDownloadDeps,
): Promise<InboundMediaResult> {
  const { creds, descriptor, maxBytes } = params;
  const log = deps.log;
  const filename = resolveFilename(descriptor, null);

  try {
    const accessToken = await deps.tokens.getAccessToken(
      creds.clientId,
      creds.clientSecret,
    );

    const apiResp = await fetchWithTimeout(
      `${DINGTALK_API_BASE}/v1.0/robot/messageFiles/download`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-acs-dingtalk-access-token": accessToken,
        },
        body: JSON.stringify({
          downloadCode: descriptor.downloadCode,
          robotCode: creds.clientId,
        }),
      },
      { fetchFn: deps.fetchFn, timeoutMs: REQUEST_TIMEOUT },
    );

    if (!apiResp.ok) {
      log?.warn(`inbound media: download-url request failed HTTP ${apiResp.status}`);
      return { ok: false, error: "download_failed", filename };
    }

    const apiData = await readJsonBody<{ downloadUrl?: string }>(apiResp);
    if (!apiData.downloadUrl) {
      log?.warn("inbound media: DingTalk returned no downloadUrl");
      return { ok: false, error: "download_failed", filename };
    }

    // The signed download URL carries no OAuth token, but http.ts never echoes
    // URLs regardless (defence in depth).
    const fileResp = await fetchWithTimeout(
      apiData.downloadUrl,
      { method: "GET" },
      { fetchFn: deps.fetchFn, timeoutMs: UPLOAD_TIMEOUT },
    );
    if (!fileResp.ok) {
      log?.warn(`inbound media: file GET failed HTTP ${fileResp.status}`);
      return { ok: false, error: "download_failed", filename };
    }

    const buf = await fileResp.arrayBuffer();
    const data = new Uint8Array(buf);

    // MEDIA-1: hard size cap (enforced on the actual byte length, not a claim).
    const sizeGate = checkMediaSize(data.byteLength, { maxBytes });
    if (!sizeGate.ok) {
      return { ok: false, error: sizeGate.error, filename };
    }

    // MEDIA-2: effective mime by magic bytes, falling back to the HTTP header.
    const headerMime =
      fileResp.headers.get("content-type")?.split(";")[0].trim().toLowerCase() ??
      null;
    const mime = sniffMimeType(data) ?? headerMime;
    const mimeGate = checkMimeAllowed(mime);
    if (!mimeGate.ok) {
      return { ok: false, error: mimeGate.error, filename };
    }

    return {
      ok: true,
      attachment: {
        mimeType: mime as string,
        filename: resolveFilename(descriptor, mime),
        data,
      },
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log?.warn(`inbound media download failed: ${message}`);
    return { ok: false, error: "download_failed", filename };
  }
}
