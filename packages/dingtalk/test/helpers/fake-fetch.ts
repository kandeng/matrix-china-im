/**
 * Shared offline HTTP test helpers for the DingTalk outbound suite.
 *
 * The outbound path takes an injectable `fetch`; these helpers build a recording
 * fake that returns real `Response` objects so `resp.ok`/`resp.text()`/
 * `resp.json()` behave exactly as in production, with zero network access
 * (design.md Part L verifier constraint).
 */
import type { FetchFn } from "../../src/http.js";

export interface RecordedCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  /** The request body as a string when it is a string; else the raw value. */
  body: unknown;
}

export type Responder = (url: string, init: RequestInit) => Response;

export interface FakeFetch {
  fetchFn: FetchFn;
  calls: RecordedCall[];
}

/** Build a JSON `Response` with the given status. */
export function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** Build a plain-text `Response` (for gateway error pages). */
export function textResponse(status: number, body: string): Response {
  return new Response(body, {
    status,
    headers: { "Content-Type": "text/plain" },
  });
}

function headersToRecord(init: RequestInit): Record<string, string> {
  const out: Record<string, string> = {};
  const h = init.headers;
  if (!h) return out;
  if (Array.isArray(h)) {
    for (const [k, v] of h) out[k] = v;
    return out;
  }
  if (typeof (h as Headers).forEach === "function") {
    (h as Headers).forEach((v, k) => {
      out[k] = v;
    });
    return out;
  }
  for (const [k, v] of Object.entries(h as Record<string, string>)) out[k] = v;
  return out;
}

/**
 * Create a recording fake `fetch`. Every call is captured (url/method/headers/
 * body) and the `responder` produces the `Response`.
 */
export function makeFakeFetch(responder: Responder): FakeFetch {
  const calls: RecordedCall[] = [];
  const fetchFn = (async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = typeof input === "string" ? input : input.toString();
    const effective = init ?? {};
    calls.push({
      url,
      method: effective.method ?? "GET",
      headers: headersToRecord(effective),
      body: effective.body,
    });
    return responder(url, effective);
  }) as unknown as FetchFn;
  return { fetchFn, calls };
}

/** Parse a recorded JSON string body, or return null when not a JSON string. */
export function parseJsonBody(call: RecordedCall): unknown {
  if (typeof call.body === "string") {
    try {
      return JSON.parse(call.body);
    } catch {
      return null;
    }
  }
  return null;
}
