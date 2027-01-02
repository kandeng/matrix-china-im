/**
 * WeCom webhook transport (public HTTP callback).
 *
 * Ports the webhook half of openclaw-china `extensions/wecom/src/monitor.ts`
 * (`handleWecomWebhookRequest`, `registerWecomWebhookTarget`, and the encrypted
 * reply/parse helpers) (MIT, version 2026.3.9-1); see /THIRD_PARTY_NOTICES.txt and
 * /vendor/UPSTREAM.md.
 *
 * Two deliberate thin-adapter changes (design.md D.2/F):
 *   1. The upstream handler was welded to Moltbot's inline agent dispatch + a
 *      streaming-reply state machine (it answered a POST with a `stream`
 *      placeholder and later appended agent chunks). Here the bridge runs NO
 *      inline agent: a decoded callback is handed to the adapter via an injected
 *      `onMessage` hook and the POST is acknowledged with an encrypted empty
 *      JSON body. The actual content reply goes out-of-band to the single-use
 *      `response_url` (see ./outbound-reply.js), which this module registers.
 *   2. The multi-account `ResolvedWecomAccount`/`PluginConfig` target shape is
 *      reduced to the crypto-relevant fields (token / encodingAESKey / receiveId),
 *      one bridge == one account.
 *
 * Verification + decryption reuse the ported primitives in ./crypto.js
 * (`verifyWecomSignature`, `decryptWecomEncrypted`, `encryptWecomPlaintext`,
 * `computeWecomMsgSignature`), so the whole path is offline-testable.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  computeWecomMsgSignature,
  decryptWecomEncrypted,
  encryptWecomPlaintext,
  verifyWecomSignature,
} from "./crypto.js";
import type { WecomInboundMessage } from "./types.js";
import { resolveChatId, resolveChatType, resolveSenderId } from "./inbound.js";
import {
  handleTempMediaRequest,
  registerResponseUrl,
  rememberAccountPublicBaseUrl,
} from "./outbound-reply.js";
import type { Logger } from "./logger.js";

/** Crypto-relevant account fields for a webhook target. */
export interface WecomWebhookAccount {
  accountId: string;
  token: string;
  encodingAESKey: string;
  receiveId?: string;
}

/** Context handed to the adapter alongside a decoded webhook message. */
export interface WecomWebhookMessageMeta {
  accountId: string;
  /** Bare conversation id (group chatid or sender userid), matching inbound. */
  to: string;
  /** Single-use reply URL embedded in the callback, when present. */
  responseUrl?: string;
  /** Local receive time (ms). */
  receivedAt: number;
}

/** A registered webhook endpoint (one per bridge account/path). */
export interface WecomWebhookTarget {
  path: string;
  account: WecomWebhookAccount;
  /** Invoked for every successfully decoded inbound callback. */
  onMessage: (msg: WecomInboundMessage, meta: WecomWebhookMessageMeta) => void;
  log?: Logger;
}

const webhookTargets = new Map<string, WecomWebhookTarget[]>();

const MAX_BODY_BYTES = 1024 * 1024;

/** Normalize a webhook route path (leading slash, no trailing slash). */
export function normalizeWebhookPath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "/";
  const withSlash = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  if (withSlash.length > 1 && withSlash.endsWith("/")) return withSlash.slice(0, -1);
  return withSlash;
}

/** Register a webhook target; returns an unregister function. */
export function registerWecomWebhookTarget(target: WecomWebhookTarget): () => void {
  const key = normalizeWebhookPath(target.path);
  const normalizedTarget: WecomWebhookTarget = { ...target, path: key };
  const existing = webhookTargets.get(key) ?? [];
  webhookTargets.set(key, [...existing, normalizedTarget]);
  return () => {
    const updated = (webhookTargets.get(key) ?? []).filter(
      (entry) => entry !== normalizedTarget,
    );
    if (updated.length > 0) webhookTargets.set(key, updated);
    else webhookTargets.delete(key);
  };
}

/** Clear every registered webhook target (tests only). */
export function clearWecomWebhookTargets(): void {
  webhookTargets.clear();
}

function resolveQueryParams(req: IncomingMessage): URLSearchParams {
  const url = new URL(req.url ?? "/", "http://localhost");
  return url.searchParams;
}

function resolvePath(req: IncomingMessage): string {
  const url = new URL(req.url ?? "/", "http://localhost");
  return normalizeWebhookPath(url.pathname || "/");
}

function resolveSignatureParam(params: URLSearchParams): string {
  return (
    params.get("msg_signature") ??
    params.get("msgsignature") ??
    params.get("signature") ??
    ""
  );
}

function extractXmlTag(xml: string, tag: string): string | undefined {
  if (!xml || !tag) return undefined;
  const escapedTag = tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`<${escapedTag}(?:\\s[^>]*)?>([\\s\\S]*?)</${escapedTag}>`, "i");
  const m = re.exec(xml);
  if (!m) return undefined;
  const body = m[1] ?? "";
  const cdata = /^<!\[CDATA\[([\s\S]*?)\]\]>$/i.exec(body.trim());
  if (cdata) return cdata[1] ?? "";
  return body;
}

function pickFirstNonEmpty(...values: Array<string | undefined>): string {
  for (const value of values) {
    const trimmed = value?.trim();
    if (trimmed) return trimmed;
  }
  return "";
}

/** Read + parse the request body (JSON `{encrypt}` or XML `<Encrypt>`). */
async function readRequestBody(
  req: IncomingMessage,
  maxBytes: number,
): Promise<{ ok: boolean; value?: unknown; error?: string }> {
  const chunks: Buffer[] = [];
  let total = 0;
  return await new Promise((resolve) => {
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        resolve({ ok: false, error: "payload too large" });
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        if (!raw.trim()) {
          resolve({ ok: false, error: "empty payload" });
          return;
        }
        const trimmed = raw.trim();
        if (trimmed.startsWith("<")) {
          const encrypt = pickFirstNonEmpty(extractXmlTag(trimmed, "Encrypt"));
          if (encrypt) resolve({ ok: true, value: { Encrypt: encrypt } });
          else resolve({ ok: false, error: "xml body missing Encrypt tag" });
          return;
        }
        resolve({ ok: true, value: JSON.parse(raw) as unknown });
      } catch (err) {
        resolve({ ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    });
    req.on("error", (err) => {
      resolve({ ok: false, error: err instanceof Error ? err.message : String(err) });
    });
  });
}

/**
 * Parse decrypted plaintext into a `WecomInboundMessage`. JSON is the primary
 * format (the AI-bot callback delivers JSON); a minimal XML fallback maps the
 * common group-bot fields so XML callbacks still normalize.
 */
export function parseWecomPlainMessage(raw: string): WecomInboundMessage {
  const trimmed = raw.trim();
  if (trimmed.startsWith("<")) {
    const msgtype = pickFirstNonEmpty(
      extractXmlTag(trimmed, "MsgType"),
      extractXmlTag(trimmed, "msgtype"),
    ).toLowerCase();
    const chattype = pickFirstNonEmpty(
      extractXmlTag(trimmed, "ChatType"),
      extractXmlTag(trimmed, "chattype"),
    ).toLowerCase();
    const fromBlock = extractXmlTag(trimmed, "From") ?? "";
    const userid = pickFirstNonEmpty(
      extractXmlTag(fromBlock, "UserId"),
      extractXmlTag(trimmed, "FromUserName"),
      extractXmlTag(trimmed, "UserId"),
    );
    const result: Record<string, unknown> = {
      msgtype,
      chattype: chattype === "group" ? "group" : "single",
      chatid: pickFirstNonEmpty(extractXmlTag(trimmed, "ChatId")),
      msgid: pickFirstNonEmpty(extractXmlTag(trimmed, "MsgId")),
      from: {
        userid,
        name: pickFirstNonEmpty(extractXmlTag(fromBlock, "Name")),
      },
    };
    const webhookUrl = pickFirstNonEmpty(
      extractXmlTag(trimmed, "WebhookUrl"),
      extractXmlTag(trimmed, "response_url"),
    );
    if (webhookUrl) result.response_url = webhookUrl;
    if (msgtype === "text") {
      const textBlock = extractXmlTag(trimmed, "Text") ?? "";
      result.text = {
        content: pickFirstNonEmpty(
          extractXmlTag(textBlock, "Content"),
          extractXmlTag(trimmed, "Content"),
        ),
      };
    }
    return result as WecomInboundMessage;
  }

  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return {};
    return parsed as WecomInboundMessage;
  } catch {
    return {};
  }
}

function buildEncryptedJsonReply(params: {
  account: WecomWebhookAccount;
  plaintextJson: unknown;
  nonce: string;
  timestamp: string;
}): { encrypt: string; msgsignature: string; timestamp: string; nonce: string } {
  const plaintext = JSON.stringify(params.plaintextJson ?? {});
  const encrypt = encryptWecomPlaintext({
    encodingAESKey: params.account.encodingAESKey ?? "",
    receiveId: params.account.receiveId ?? "",
    plaintext,
  });
  const msgsignature = computeWecomMsgSignature({
    token: params.account.token ?? "",
    timestamp: params.timestamp,
    nonce: params.nonce,
    encrypt,
  });
  return {
    encrypt,
    msgsignature,
    timestamp: params.timestamp,
    nonce: params.nonce,
  };
}

function jsonOk(res: ServerResponse, body: unknown): void {
  res.statusCode = 200;
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  res.end(JSON.stringify(body));
}

/**
 * Handle an inbound WeCom webhook request. Returns true when the request was
 * handled (a registered target matched the path), false to let the caller 404.
 *
 * GET  -> URL verification: validate the signature, decrypt `echostr`, echo the
 *         plaintext back (WeCom handshake).
 * POST -> encrypted callback: validate the signature, decrypt the body, parse a
 *         `WecomInboundMessage`, register its `response_url`, hand it to the
 *         target's `onMessage`, and acknowledge with an encrypted empty body.
 */
export async function handleWecomWebhookRequest(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  if (await handleTempMediaRequest(req, res)) {
    return true;
  }

  const path = resolvePath(req);
  const targets = webhookTargets.get(path);
  if (!targets || targets.length === 0) return false;

  const query = resolveQueryParams(req);
  const timestamp = query.get("timestamp") ?? "";
  const nonce = query.get("nonce") ?? "";
  const signature = resolveSignatureParam(query);

  const primary = targets[0]!;
  const log = primary.log;
  log?.debug(`incoming ${req.method} webhook on ${path}`);

  if (req.method === "GET") {
    const echostr = query.get("echostr") ?? "";
    if (!timestamp || !nonce || !signature || !echostr) {
      res.statusCode = 400;
      res.end("missing query params");
      return true;
    }

    const target = targets.find((candidate) => {
      if (!candidate.account.token) return false;
      return verifyWecomSignature({
        token: candidate.account.token,
        timestamp,
        nonce,
        encrypt: echostr,
        signature,
      });
    });

    if (!target || !target.account.encodingAESKey) {
      res.statusCode = 401;
      res.end("unauthorized");
      return true;
    }

    try {
      const plain = decryptWecomEncrypted({
        encodingAESKey: target.account.encodingAESKey,
        receiveId: target.account.receiveId ?? "",
        encrypt: echostr,
      });
      rememberAccountPublicBaseUrl(target.account.accountId, req);
      res.statusCode = 200;
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.end(plain);
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      res.statusCode = 400;
      res.end(msg || "decrypt failed");
      return true;
    }
  }

  if (req.method !== "POST") {
    res.statusCode = 405;
    res.setHeader("Allow", "GET, POST");
    res.end("Method Not Allowed");
    return true;
  }

  if (!timestamp || !nonce || !signature) {
    res.statusCode = 400;
    res.end("missing query params");
    return true;
  }

  const body = await readRequestBody(req, MAX_BODY_BYTES);
  if (!body.ok) {
    res.statusCode = body.error === "payload too large" ? 413 : 400;
    res.end(body.error ?? "invalid payload");
    return true;
  }

  const record =
    body.value && typeof body.value === "object"
      ? (body.value as Record<string, unknown>)
      : null;
  const encrypt = record ? String(record.encrypt ?? record.Encrypt ?? "") : "";
  if (!encrypt) {
    res.statusCode = 400;
    res.end("missing encrypt");
    return true;
  }

  const target = targets.find((candidate) => {
    if (!candidate.account.token) return false;
    return verifyWecomSignature({
      token: candidate.account.token,
      timestamp,
      nonce,
      encrypt,
      signature,
    });
  });

  if (!target) {
    res.statusCode = 401;
    res.end("unauthorized");
    return true;
  }
  rememberAccountPublicBaseUrl(target.account.accountId, req);

  if (!target.account.encodingAESKey) {
    res.statusCode = 500;
    res.end("wecom not configured");
    return true;
  }

  let plain: string;
  try {
    plain = decryptWecomEncrypted({
      encodingAESKey: target.account.encodingAESKey,
      receiveId: target.account.receiveId ?? "",
      encrypt,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    res.statusCode = 400;
    res.end(msg || "decrypt failed");
    return true;
  }

  const msg = parseWecomPlainMessage(plain);
  // Key the response_url by the BARE conversation id so it matches the
  // `remoteConversationId` the adapter echoes back on outbound sends.
  const senderId = resolveSenderId(msg);
  const chatType = resolveChatType(msg);
  const to = resolveChatId(msg, senderId, chatType);
  const responseUrl = typeof msg.response_url === "string" ? msg.response_url.trim() : "";
  if (responseUrl) {
    registerResponseUrl({
      accountId: target.account.accountId,
      to,
      responseUrl,
    });
  }

  const meta: WecomWebhookMessageMeta = {
    accountId: target.account.accountId,
    to,
    receivedAt: Date.now(),
  };
  if (responseUrl) meta.responseUrl = responseUrl;

  try {
    target.onMessage(msg, meta);
  } catch (err) {
    log?.error(
      `webhook onMessage failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  // Acknowledge with an encrypted empty body; content replies go via response_url.
  jsonOk(
    res,
    buildEncryptedJsonReply({
      account: target.account,
      plaintextJson: {},
      nonce,
      timestamp,
    }),
  );
  return true;
}
