/**
 * WeCom outbound orchestration (proactive send).
 *
 * Re-implements the proactive-send half of openclaw-china
 * `extensions/wecom/src/ws-gateway.ts` (`sendWecomWsProactiveCommand`,
 * `sendWecomWsProactiveText`, `sendWecomWsProactiveMedia`) (MIT, version
 * 2026.3.9-1); see /THIRD_PARTY_NOTICES.txt and /vendor/UPSTREAM.md. The
 * upstream code was coupled to Moltbot's runtime + a per-account "activated
 * conversation" registry; both are gone here. In their place:
 *   - a LOCAL markdown-aware chunker (`chunkMarkdown`) honouring the WeCom
 *     per-message cap (config `textChunkLimit`);
 *   - an injectable `OutboundTransport` port (satisfied by the Batch 4 WS
 *     transport) exposing `sendMessage` / `uploadMedia` / `sendMediaMessage`;
 *   - a `createOutboundSender` factory mapping a core `OutboundMessage` onto
 *     markdown text chunks + native media sends and returning a core
 *     `SendResult`.
 *
 * The in-turn *streaming* reply path lives in ./reply-context.js; this file is
 * the out-of-turn (proactive) path only. Generic semantics (media size/mime
 * gating, F.3 failure notices) stay in @matrix-china-im/core (DESIGN.md Part F
 * "thin adapters").
 */
import {
  buildMediaFailureNotice,
  checkMediaSize,
  sniffMimeType,
  type MediaAttachment,
  type MediaFailureCode,
  type OutboundMessage,
  type SendResult,
} from "@matrix-china-im/core";
import type { WecomWsFrame, WecomWsNativeMediaType } from "./types.js";
import type { Logger } from "./logger.js";

/**
 * The transport surface the proactive sender needs. Structural, so the Batch 4
 * `WecomTransport` (wrapping the real `WSClient`) satisfies it and tests can
 * supply an offline fake.
 */
export interface OutboundTransport {
  /** Proactive `aibot_send_msg` (or SDK `sendMessage`) to a chat/user id. */
  sendMessage(chatId: string, body: Record<string, unknown>): Promise<WecomWsFrame>;
  /** Upload media bytes, returning the WeCom `media_id`. */
  uploadMedia(
    data: Uint8Array,
    opts: { type: WecomWsNativeMediaType; filename: string },
  ): Promise<{ media_id?: string; type?: string }>;
  /** Proactive native-media send using an uploaded `media_id`. */
  sendMediaMessage(
    chatId: string,
    mediaType: WecomWsNativeMediaType,
    mediaId: string,
  ): Promise<WecomWsFrame>;
}

/** WeCom errcodes worth retrying (system busy / API frequency limit). */
const RETRIABLE_ERRCODES = new Set<number>([-1, 45009, 45011]);

/** A fenced-code-block delimiter (```), possibly indented. */
const FENCE_RE = /^\s*```/;

/** An error carrying a WeCom `errcode` for retriability classification. */
export class WecomSendError extends Error {
  readonly errcode: number | undefined;
  constructor(message: string, errcode?: number) {
    super(message);
    this.name = "WecomSendError";
    this.errcode = errcode;
  }
}

/**
 * Split text into blank-line-separated blocks, keeping fenced code blocks intact
 * (a blank line inside a fence does not end the block).
 */
function splitBlocks(text: string): string[] {
  const lines = text.split("\n");
  const blocks: string[] = [];
  let current: string[] = [];
  let inFence = false;
  for (const line of lines) {
    if (FENCE_RE.test(line)) inFence = !inFence;
    if (line.trim().length === 0 && !inFence) {
      if (current.length > 0) {
        blocks.push(current.join("\n"));
        current = [];
      }
    } else {
      current.push(line);
    }
  }
  if (current.length > 0) blocks.push(current.join("\n"));
  return blocks;
}

/** Hard-split an oversized block by lines, then by characters. */
function splitOversized(block: string, limit: number): string[] {
  const out: string[] = [];
  let buf = "";
  for (const line of block.split("\n")) {
    if (line.length > limit) {
      if (buf.length > 0) {
        out.push(buf);
        buf = "";
      }
      for (let i = 0; i < line.length; i += limit) {
        out.push(line.slice(i, i + limit));
      }
      continue;
    }
    const sep = buf.length > 0 ? "\n" : "";
    if (buf.length + sep.length + line.length > limit) {
      out.push(buf);
      buf = line;
    } else {
      buf = buf + sep + line;
    }
  }
  if (buf.length > 0) out.push(buf);
  return out;
}

/**
 * Chunk markdown text into pieces of at most `limit` characters, preferring to
 * break at block (blank-line) boundaries, then line boundaries, then hard-split.
 * Fenced code blocks are never split at a blank line inside the fence. Pure.
 */
export function chunkMarkdown(text: string, limit: number): string[] {
  if (limit <= 0) return [text];
  if (text.length <= limit) return [text];

  const chunks: string[] = [];
  let buf = "";
  const flush = (): void => {
    if (buf.length > 0) {
      chunks.push(buf);
      buf = "";
    }
  };

  for (const block of splitBlocks(text)) {
    if (block.length > limit) {
      flush();
      for (const piece of splitOversized(block, limit)) chunks.push(piece);
      continue;
    }
    const sep = buf.length > 0 ? "\n\n" : "";
    if (buf.length + sep.length + block.length > limit) {
      flush();
      buf = block;
    } else {
      buf = buf + sep + block;
    }
  }
  flush();

  return chunks.length > 0 ? chunks : [text.slice(0, limit)];
}

/** Map a (sniffed or claimed) mime to the WeCom native media type. */
export function mediaTypeForMime(mime: string): WecomWsNativeMediaType {
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("audio/")) return "voice";
  if (mime.startsWith("video/")) return "video";
  return "file";
}

/** Outcome of the pure outbound-media gate. */
export type OutboundMediaGate =
  | { ok: true; mediaType: WecomWsNativeMediaType; mime: string; size: number }
  | { ok: false; error: MediaFailureCode };

/**
 * Gate + classify an outbound attachment using core rules (AMSS MEDIA-1/MEDIA-2):
 * enforce the hard size cap (WeCom native image cap, config `maxMediaBytes`),
 * sniff the effective mime (never trust the claim), and map it to the WeCom
 * native media type. Pure and offline-testable.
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

/**
 * Strip a `group:`/`user:` routing prefix (as produced by `resolveWecomWsTarget`)
 * to recover the bare WeCom chatid/userid used for proactive send.
 */
export function resolveProactiveChatId(to: string): string {
  if (to.startsWith("group:")) return to.slice(6);
  if (to.startsWith("user:")) return to.slice(5);
  return to;
}

/** Throw when a WeCom response frame carries a non-zero errcode. */
function assertFrameOk(frame: WecomWsFrame | undefined, op: string): void {
  const errcode = typeof frame?.errcode === "number" ? frame.errcode : undefined;
  if (errcode !== undefined && errcode !== 0) {
    throw new WecomSendError(
      `WeCom ${op} failed: ${errcode} ${frame?.errmsg ?? ""}`.trim(),
      errcode,
    );
  }
}

/** Pull a remote message id out of a WeCom response frame, if present. */
function extractRemoteMessageId(frame: WecomWsFrame | undefined): string | undefined {
  const body = frame?.body as Record<string, unknown> | undefined;
  const candidates = [body?.msgid, body?.msg_id];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
  }
  return undefined;
}

/** Build a media-rejection error carrying the core F.3 failure code. */
function mediaRejectedError(code: MediaFailureCode, filename: string): Error {
  const err = new Error(`WeCom media rejected: ${code} (${filename})`);
  err.name = "MediaRejectedError";
  return err;
}

/** Pull an F.3 media-failure code out of a thrown media-rejection error. */
function extractMediaFailureCode(err: unknown): MediaFailureCode | undefined {
  if (err instanceof Error && err.name === "MediaRejectedError") {
    const m = /media rejected: (\w+)/.exec(err.message);
    if (m) return m[1] as MediaFailureCode;
  }
  return undefined;
}

/** Heuristic: is this a transport-level error worth retrying? */
function isRetriableTransportError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return /not connected|reconnect|timeout|timed out|ECONNRESET|EPIPE|socket hang up/i.test(
    message,
  );
}

export interface OutboundSenderConfig {
  /** WeCom per-message markdown cap (config `textChunkLimit`). */
  textChunkLimit: number;
  /** Hard media cap in bytes (config `maxMediaBytes`, native image cap 10 MB). */
  maxMediaBytes: number;
}

export interface OutboundSenderDeps {
  transport: OutboundTransport;
  log?: Logger | undefined;
}

export interface OutboundSender {
  /** Send a core OutboundMessage proactively; returns a core SendResult. */
  send(out: OutboundMessage): Promise<SendResult>;
}

/**
 * Classify a thrown send error into a core `SendResult` (ok:false). A clean
 * media rejection is never retriable and surfaces its F.3 code (so the caller
 * can emit a media-failure notice); a WeCom errcode is retriable only for the
 * busy/frequency-limit set; transport errors are retriable by heuristic.
 */
export function classifyWecomError(
  err: unknown,
  out: OutboundMessage,
  log?: Logger,
): SendResult {
  const message = err instanceof Error ? err.message : String(err);
  const result: SendResult = { ok: false, retriable: false };

  const code = extractMediaFailureCode(err);
  if (code !== undefined) {
    result.errorCode = code;
    const first = out.media && out.media.length > 0 ? out.media[0] : undefined;
    const noticeOpts: { filename?: string } = {};
    if (first?.filename !== undefined) noticeOpts.filename = first.filename;
    const notice = buildMediaFailureNotice(code, noticeOpts);
    log?.info(`media-failure notice: ${notice.body}`);
    log?.warn(`outbound media rejected (code=${code}): ${message}`);
    return result;
  }

  if (err instanceof WecomSendError && err.errcode !== undefined) {
    result.retriable = RETRIABLE_ERRCODES.has(err.errcode);
  } else {
    result.retriable = isRetriableTransportError(err);
  }
  log?.warn(`outbound send failed (retriable=${result.retriable}): ${message}`);
  return result;
}

/**
 * Create the proactive outbound sender. Text is chunked and sent as WeCom
 * markdown; each media attachment is size/mime-gated, uploaded, then sent as a
 * native media message.
 */
export function createOutboundSender(
  config: OutboundSenderConfig,
  deps: OutboundSenderDeps,
): OutboundSender {
  const { transport, log } = deps;

  async function send(out: OutboundMessage): Promise<SendResult> {
    const chatId = resolveProactiveChatId(out.remoteConversationId);
    if (!chatId) {
      return { ok: false, retriable: false };
    }

    let lastMessageId: string | undefined;
    let didSend = false;

    try {
      const text = out.text ?? "";
      if (text.trim().length > 0) {
        for (const chunk of chunkMarkdown(text, config.textChunkLimit)) {
          const frame = await transport.sendMessage(chatId, {
            msgtype: "markdown",
            markdown: { content: chunk },
          });
          assertFrameOk(frame, "proactive send");
          didSend = true;
          lastMessageId = extractRemoteMessageId(frame) ?? lastMessageId;
        }
      }

      for (const attachment of out.media ?? []) {
        const gate = resolveOutboundMediaType(attachment, config.maxMediaBytes);
        if (!gate.ok) {
          throw mediaRejectedError(gate.error, attachment.filename);
        }
        const uploaded = await transport.uploadMedia(attachment.data, {
          type: gate.mediaType,
          filename: attachment.filename || "file",
        });
        const mediaId = String(uploaded?.media_id ?? "").trim();
        if (!mediaId) {
          throw new WecomSendError("WeCom media upload returned no media_id");
        }
        const frame = await transport.sendMediaMessage(chatId, gate.mediaType, mediaId);
        assertFrameOk(frame, "proactive media send");
        didSend = true;
        lastMessageId = extractRemoteMessageId(frame) ?? lastMessageId;
      }

      if (!didSend) {
        // Nothing to send (empty text, no media): treat as a no-op success.
        return { ok: true, retriable: false };
      }

      const result: SendResult = { ok: true, retriable: false };
      if (lastMessageId !== undefined) result.remoteMessageId = lastMessageId;
      return result;
    } catch (err) {
      return classifyWecomError(err, out, log);
    }
  }

  return { send };
}
