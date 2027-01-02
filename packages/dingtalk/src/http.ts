/**
 * HTTP transport helpers for the DingTalk outbound path.
 *
 * Ported/reshaped from openclaw-china `extensions/dingtalk/src/{client,send,
 * media,card}.ts` (MIT, version 2026.3.9-1); see /THIRD_PARTY_NOTICES.txt and
 * /vendor/UPSTREAM.md. Upstream inlined an `AbortController` + `setTimeout` in
 * every call site; here that boilerplate is factored into one `fetchWithTimeout`
 * and `fetch` is injectable so the whole outbound path is unit-testable offline
 * (design.md Part L verifier: recorded fixtures, no live network).
 *
 * SECURITY: several DingTalk endpoints carry the OAuth token in the *query
 * string* (e.g. `/media/upload?access_token=...`). Error messages and logs built
 * here therefore never echo the URL — only the status/timeout — so a token cannot
 * leak through an exception string (design.md I.3, complements logger redaction).
 */

/** Injectable fetch. Node 22 provides a global `fetch`; tests pass a fake. */
export type FetchFn = typeof globalThis.fetch;

/** DingTalk v1.0 REST base. */
export const DINGTALK_API_BASE = "https://api.dingtalk.com";
/** DingTalk legacy OAPI base (used by `/media/upload`). */
export const DINGTALK_OAPI_BASE = "https://oapi.dingtalk.com";

/** Default request timeout (ms). */
export const REQUEST_TIMEOUT = 30_000;
/** Media upload timeout (ms) — uploads are slower than JSON calls. */
export const UPLOAD_TIMEOUT = 60_000;
/** OAuth token request timeout (ms). */
export const TOKEN_REQUEST_TIMEOUT = 10_000;

/**
 * Options accepted by the timeout-wrapped fetch helper. The `| undefined` is
 * required under `exactOptionalPropertyTypes` so callers can forward a
 * possibly-undefined `opts.fetchFn` without a conditional rebuild.
 */
export interface FetchWithTimeoutOptions {
  fetchFn?: FetchFn | undefined;
  timeoutMs?: number | undefined;
}

/** Raised when a request exceeds its timeout (URL intentionally omitted). */
export class DingtalkTimeoutError extends Error {
  readonly timeoutMs: number;
  constructor(timeoutMs: number) {
    super(`DingTalk request timed out after ${timeoutMs}ms`);
    this.name = "DingtalkTimeoutError";
    this.timeoutMs = timeoutMs;
  }
}

/**
 * Run a `fetch` with an AbortController-driven timeout. The caller's `init` is
 * preserved and a `signal` is attached; on abort a `DingtalkTimeoutError` is
 * thrown instead of leaking the (possibly token-bearing) URL.
 */
export async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  opts: FetchWithTimeoutOptions = {},
): Promise<Response> {
  const fetchFn = opts.fetchFn ?? globalThis.fetch;
  const timeoutMs = opts.timeoutMs ?? REQUEST_TIMEOUT;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchFn(url, { ...init, signal: controller.signal });
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      throw new DingtalkTimeoutError(timeoutMs);
    }
    throw err;
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * Read a response body as JSON, tolerating non-JSON error pages by returning an
 * empty object (DingTalk occasionally returns HTML/plain text on gateway errors).
 */
export async function readJsonBody<T>(resp: Response): Promise<T> {
  const text = await resp.text();
  if (text.length === 0) return {} as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    return {} as T;
  }
}

/** True when an unknown thrown value looks like a network/timeout abort. */
export function isRetriableError(err: unknown): boolean {
  if (err instanceof DingtalkTimeoutError) return true;
  if (err instanceof Error) {
    const name = err.name;
    // Node fetch surfaces transport faults as TypeError ("fetch failed") and
    // aborted requests as AbortError; both are worth a retry.
    return name === "AbortError" || name === "TypeError";
  }
  return false;
}
