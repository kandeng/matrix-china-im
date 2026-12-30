/**
 * WeCom webhook reply endpoints + temp-media serving.
 *
 * Ported from openclaw-china `extensions/wecom/src/outbound-reply.ts`
 * (MIT, version 2026.3.9-1); see /THIRD_PARTY_NOTICES.txt and /vendor/UPSTREAM.md.
 *
 * Webhook-mode replies are delivered out-of-band to a single-use `response_url`
 * that WeCom embeds in each inbound callback. This module keeps a small TTL-bound
 * store of those endpoints (keyed by account + routing target) plus a token-guarded
 * temp-media registry used to publish bridge-local files at a public URL when a
 * callback needs to reference media the bridge produced.
 *
 * The store is intentionally module-global and framework-free (plain `node:http`
 * types) so it can be exercised offline; the adapter (Batch 5) registers/consumes
 * endpoints and never touches the network here.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";

type ResponseEndpoint = {
  url: string;
  createdAt: number;
  expiresAt: number;
};

type TempMediaEntry = {
  id: string;
  token: string;
  filePath: string;
  fileName: string;
  createdAt: number;
  expiresAt: number;
};

const RESPONSE_URL_TTL_MS = 55 * 60 * 1000;
const TEMP_MEDIA_TTL_MS = 15 * 60 * 1000;
const TEMP_MEDIA_PREFIX = "/wecom-media";

const responseEndpoints = new Map<string, ResponseEndpoint[]>();
const accountPublicBaseUrl = new Map<string, string>();
const tempMedia = new Map<string, TempMediaEntry>();

function endpointKey(accountId: string, to: string): string {
  return `${accountId}::${to}`;
}

function now(): number {
  return Date.now();
}

function normalizeHeaderValue(value: string | string[] | undefined): string {
  if (Array.isArray(value)) return value[0] ?? "";
  return typeof value === "string" ? value : "";
}

function pickFirstHeaderPart(value: string): string {
  return (
    value
      .split(",")
      .map((item) => item.trim())
      .find(Boolean) ?? ""
  );
}

function normalizeProto(raw: string): string {
  const lower = raw.trim().toLowerCase();
  if (lower === "https" || lower === "http") return lower;
  return "https";
}

function guessContentType(fileName: string): string {
  const ext = path.extname(fileName).toLowerCase();
  switch (ext) {
    case ".pdf":
      return "application/pdf";
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".gif":
      return "image/gif";
    case ".webp":
      return "image/webp";
    case ".txt":
      return "text/plain; charset=utf-8";
    case ".json":
      return "application/json";
    case ".mp3":
      return "audio/mpeg";
    case ".wav":
      return "audio/wav";
    default:
      return "application/octet-stream";
  }
}

function pruneExpiredResponseUrls(): void {
  const ts = now();
  for (const [key, list] of responseEndpoints.entries()) {
    const active = list.filter((entry) => entry.expiresAt > ts);
    if (active.length > 0) {
      responseEndpoints.set(key, active);
    } else {
      responseEndpoints.delete(key);
    }
  }
}

function pruneExpiredTempMedia(): void {
  const ts = now();
  for (const [id, item] of tempMedia.entries()) {
    if (item.expiresAt <= ts) {
      tempMedia.delete(id);
    }
  }
}

/** Remember the public base URL of an account from an inbound request's headers. */
export function rememberAccountPublicBaseUrl(
  accountId: string,
  req: IncomingMessage,
): void {
  const headers = (req as { headers?: IncomingMessage["headers"] }).headers ?? {};
  const forwardedHost = pickFirstHeaderPart(
    normalizeHeaderValue(headers["x-forwarded-host"]),
  );
  const host = forwardedHost || normalizeHeaderValue(headers.host).trim();
  if (!host) return;
  const forwardedProto = pickFirstHeaderPart(
    normalizeHeaderValue(headers["x-forwarded-proto"]),
  );
  const encrypted = Boolean(
    (req.socket as { encrypted?: boolean } | undefined)?.encrypted,
  );
  const proto = normalizeProto(forwardedProto || (encrypted ? "https" : "http"));
  accountPublicBaseUrl.set(accountId, `${proto}://${host}`);
}

/** Explicitly set the public base URL of an account (deploy-time override). */
export function setAccountPublicBaseUrl(accountId: string, baseUrl: string): void {
  const normalizedAccountId = accountId.trim();
  const normalizedBaseUrl = baseUrl.trim().replace(/\/+$/, "");
  if (!normalizedAccountId || !normalizedBaseUrl) return;
  accountPublicBaseUrl.set(normalizedAccountId, normalizedBaseUrl);
}

/** Read the remembered public base URL of an account, if any. */
export function getAccountPublicBaseUrl(accountId: string): string | undefined {
  return accountPublicBaseUrl.get(accountId);
}

/** Store a single-use `response_url` for later out-of-band replies. */
export function registerResponseUrl(params: {
  accountId: string;
  to: string;
  responseUrl: string;
}): void {
  const accountId = params.accountId.trim();
  const to = params.to.trim();
  const responseUrl = params.responseUrl.trim();
  if (!accountId || !to || !responseUrl) return;
  pruneExpiredResponseUrls();
  const key = endpointKey(accountId, to);
  const list = responseEndpoints.get(key) ?? [];
  if (list.some((entry) => entry.url === responseUrl)) return;
  list.push({
    url: responseUrl,
    createdAt: now(),
    expiresAt: now() + RESPONSE_URL_TTL_MS,
  });
  responseEndpoints.set(key, list);
}

/** Consume (single-use) the most recent `response_url` for a target, if any. */
export function consumeResponseUrl(params: {
  accountId: string;
  to: string;
}): string | null {
  const accountId = params.accountId.trim();
  const to = params.to.trim();
  if (!accountId || !to) return null;
  pruneExpiredResponseUrls();
  const key = endpointKey(accountId, to);
  const list = responseEndpoints.get(key) ?? [];
  if (list.length === 0) return null;

  // response_url is single-use: consume latest and remove it from the store.
  const next = list.pop();
  if (!next?.url) return null;

  if (list.length > 0) {
    responseEndpoints.set(key, list);
  } else {
    responseEndpoints.delete(key);
  }
  return next.url;
}

/** Register a bridge-local file for token-guarded public serving. */
export async function registerTempLocalMedia(params: {
  filePath: string;
  fileName?: string;
}): Promise<{ id: string; token: string; fileName: string }> {
  pruneExpiredTempMedia();
  const absPath = path.resolve(params.filePath);
  const stat = await fs.stat(absPath);
  if (!stat.isFile()) {
    throw new Error(`Local media path is not a file: ${absPath}`);
  }
  const id = randomBytes(12).toString("hex");
  const token = randomBytes(16).toString("hex");
  const fileName = (
    params.fileName?.trim() ||
    path.basename(absPath) ||
    "file.bin"
  ).replace(/[^\w.\-]/g, "_");
  tempMedia.set(id, {
    id,
    token,
    filePath: absPath,
    fileName,
    createdAt: now(),
    expiresAt: now() + TEMP_MEDIA_TTL_MS,
  });
  return { id, token, fileName };
}

/** Build the public URL for a registered temp-media entry. */
export function buildTempMediaUrl(params: {
  baseUrl: string;
  id: string;
  token: string;
  fileName: string;
}): string {
  const base = params.baseUrl.replace(/\/+$/, "");
  const safeName = encodeURIComponent(params.fileName);
  return `${base}${TEMP_MEDIA_PREFIX}/${params.id}/${safeName}?token=${encodeURIComponent(params.token)}`;
}

/** Serve a registered temp-media file; returns false when the path is not ours. */
export async function handleTempMediaRequest(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  pruneExpiredTempMedia();
  const url = new URL(req.url ?? "/", "http://localhost");
  if (!url.pathname.startsWith(`${TEMP_MEDIA_PREFIX}/`)) return false;

  if (req.method !== "GET") {
    res.statusCode = 405;
    res.setHeader("Allow", "GET");
    res.end("Method Not Allowed");
    return true;
  }

  const parts = url.pathname.split("/").filter(Boolean);
  // /wecom-media/:id/:filename
  if (parts.length < 2) {
    res.statusCode = 404;
    res.end("Not Found");
    return true;
  }
  const id = parts[1] ?? "";
  const token = String(url.searchParams.get("token") ?? "").trim();
  const entry = tempMedia.get(id);
  if (!entry || !token || token !== entry.token) {
    res.statusCode = 404;
    res.end("Not Found");
    return true;
  }

  try {
    const data = await fs.readFile(entry.filePath);
    res.statusCode = 200;
    res.setHeader("Content-Type", guessContentType(entry.fileName));
    res.setHeader("Content-Disposition", `inline; filename="${entry.fileName}"`);
    res.end(data);
    return true;
  } catch {
    tempMedia.delete(id);
    res.statusCode = 404;
    res.end("Not Found");
    return true;
  }
}

/** Clear all module-global reply state (tests only). */
export function clearOutboundReplyState(): void {
  responseEndpoints.clear();
  accountPublicBaseUrl.clear();
  tempMedia.clear();
}
