/**
 * DingTalk outbound orchestration.
 *
 * Re-implements openclaw-china `extensions/dingtalk/src/outbound.ts` (MIT, version
 * 2026.3.9-1); see /THIRD_PARTY_NOTICES.txt and /vendor/UPSTREAM.md. The upstream
 * `dingtalkOutbound` object was coupled to Moltbot's `runtime.channel.text`
 * chunker and its `PluginConfig`; both are gone here. In their place:
 *   - a LOCAL markdown-aware chunker (`chunkMarkdown`) honouring DingTalk's 4000
 *     char per-message cap (config `textChunkLimit`);
 *   - a conversationId -> isGroup cache using the DingTalk open-conversation-id
 *     convention (group ids start with "cid");
 *   - a `createOutboundSender` factory that maps a core `OutboundMessage` onto
 *     text chunks + media sends and returns a core `SendResult`.
 *
 * Generic semantics stay in @matrix-china-im/core; this file is DingTalk transport
 * glue only (design.md Part F "thin adapters").
 */
import type {
  OutboundMessage,
  SendResult,
  MediaFailureCode,
} from "@matrix-china-im/core";
import { buildMediaFailureNotice } from "@matrix-china-im/core";
import { isRetriableError, type FetchFn } from "./http.js";
import { createTokenManager, type TokenManager } from "./token.js";
import { sendMessageDingtalk } from "./send.js";
import { sendMediaDingtalk } from "./media.js";
import type { DingtalkCredentials } from "./config.js";
import type { Logger } from "./logger.js";

/** A fenced-code-block delimiter (```), possibly indented. */
const FENCE_RE = /^\s*```/;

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

/** Parsed outbound target. */
export interface ParsedTarget {
  id: string;
  chatType: "direct" | "group";
}

/**
 * Parse a prefixed target id. `chat:<id>` forces group, `user:<id>` forces direct,
 * and an unprefixed id is classified by the DingTalk open-conversation-id
 * convention (see `isGroupConversation`).
 */
export function parseTarget(to: string): ParsedTarget {
  if (to.startsWith("chat:")) return { id: to.slice(5), chatType: "group" };
  if (to.startsWith("user:")) return { id: to.slice(5), chatType: "direct" };
  return { id: to, chatType: isGroupConversation(to) ? "group" : "direct" };
}

/**
 * DingTalk group open-conversation-ids begin with "cid"; 1:1 robot targets are
 * staff/user ids. This heuristic lets the outbound path pick the right endpoint
 * from a bare `remoteConversationId` (no conversationType is carried outbound).
 */
export function isGroupConversation(conversationId: string): boolean {
  return conversationId.startsWith("cid");
}

export interface OutboundSenderConfig {
  /** DingTalk per-message markdown cap (config `textChunkLimit`). */
  textChunkLimit: number;
  /** Hard media cap in bytes (config `maxMediaBytes`). */
  maxMediaBytes: number;
}

export interface OutboundSenderDeps {
  creds: DingtalkCredentials;
  fetchFn?: FetchFn | undefined;
  now?: (() => number) | undefined;
  log?: Logger | undefined;
  /** Injectable token manager (defaults to one bound to `fetchFn`/`now`). */
  tokens?: TokenManager | undefined;
}

export interface OutboundSender {
  /** Send a core OutboundMessage; returns a core SendResult. */
  send(out: OutboundMessage): Promise<SendResult>;
  /** Classify (and cache) whether a conversationId is a group. */
  isGroup(conversationId: string): boolean;
}

/**
 * Create the outbound sender. The conversationId -> isGroup classification is
 * cached so repeated sends to the same conversation skip re-derivation.
 */
export function createOutboundSender(
  config: OutboundSenderConfig,
  deps: OutboundSenderDeps,
): OutboundSender {
  const now = deps.now ?? ((): number => Date.now());
  const tokens =
    deps.tokens ?? createTokenManager({ fetchFn: deps.fetchFn, now });
  const groupCache = new Map<string, boolean>();

  function isGroup(conversationId: string): boolean {
    const cached = groupCache.get(conversationId);
    if (cached !== undefined) return cached;
    const result = isGroupConversation(conversationId);
    groupCache.set(conversationId, result);
    return result;
  }

  async function send(out: OutboundMessage): Promise<SendResult> {
    const target = parseTarget(out.remoteConversationId);
    const chatType = target.chatType;
    const to = target.id;
    let lastMessageId: string | undefined;

    try {
      const text = out.text ?? "";
      if (text.trim().length > 0) {
        for (const chunk of chunkMarkdown(text, config.textChunkLimit)) {
          const res = await sendMessageDingtalk(
            { creds: deps.creds, to, chatType, text: chunk },
            { tokens, fetchFn: deps.fetchFn, now },
          );
          lastMessageId = res.messageId;
        }
      }

      for (const attachment of out.media ?? []) {
        const res = await sendMediaDingtalk(
          {
            creds: deps.creds,
            to,
            chatType,
            attachment,
            maxBytes: config.maxMediaBytes,
          },
          { tokens, fetchFn: deps.fetchFn, now },
        );
        lastMessageId = res.messageId;
      }

      if (lastMessageId === undefined) {
        // Nothing to send (empty text, no media): treat as a no-op success.
        return { ok: true, retriable: false };
      }

      const result: SendResult = {
        ok: true,
        retriable: false,
        remoteMessageId: lastMessageId,
      };
      return result;
    } catch (err) {
      const retriable = isRetriableError(err);
      const message = err instanceof Error ? err.message : String(err);
      deps.log?.warn(`outbound send failed (retriable=${retriable}): ${message}`);

      // A clean media rejection (oversize/unsupported) is not retriable; surface
      // the F.3 code so the caller can emit a media-failure notice.
      const code = extractMediaFailureCode(err);
      const result: SendResult = { ok: false, retriable };
      if (code !== undefined) {
        result.errorCode = code;
        // Build (and log) the human-readable notice for parity with core F.3.
        const filename = firstFilename(out);
        const noticeOpts: { filename?: string } = {};
        if (filename !== undefined) noticeOpts.filename = filename;
        const notice = buildMediaFailureNotice(code, noticeOpts);
        deps.log?.info(`media-failure notice: ${notice.body}`);
      }
      return result;
    }
  }

  return { send, isGroup };
}

/** Pull an F.3 media-failure code out of a thrown media-rejection error. */
function extractMediaFailureCode(err: unknown): MediaFailureCode | undefined {
  if (err instanceof Error && err.name === "MediaRejectedError") {
    const m = /media rejected: (\w+)/.exec(err.message);
    if (m) return m[1] as MediaFailureCode;
  }
  return undefined;
}

function firstFilename(out: OutboundMessage): string | undefined {
  return out.media && out.media.length > 0 ? out.media[0].filename : undefined;
}
