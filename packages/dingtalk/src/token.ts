/**
 * DingTalk OAuth access-token manager.
 *
 * Ported from openclaw-china `extensions/dingtalk/src/client.ts` `getAccessToken`
 * (MIT, version 2026.3.9-1); see /THIRD_PARTY_NOTICES.txt and /vendor/UPSTREAM.md.
 * Upstream kept a module-global cache keyed by clientId; that global state is
 * hostile to tests and to the one-bridge-one-account model, so here the cache is
 * encapsulated in a factory (`createTokenManager`) with injectable `fetch` and
 * clock. Semantics preserved: cache per clientId, refresh 5 minutes early.
 *
 * The DWClient (Stream connection) half of upstream client.ts is deferred to the
 * live transport in Batch 4; only token management is needed by the outbound path.
 */
import {
  fetchWithTimeout,
  readJsonBody,
  TOKEN_REQUEST_TIMEOUT,
  type FetchFn,
} from "./http.js";

/** DingTalk OAuth2 token endpoint. */
const OAUTH_URL = "https://api.dingtalk.com/v1.0/oauth2/accessToken";

/** Refresh this long before expiry to avoid mid-send token lapses. */
const TOKEN_REFRESH_BUFFER = 5 * 60 * 1000;

export interface TokenManagerOptions {
  fetchFn?: FetchFn | undefined;
  /** Injectable clock (ms since epoch) for deterministic expiry tests. */
  now?: (() => number) | undefined;
}

export interface TokenManager {
  /** Resolve a valid access token for `clientId`, fetching/caching as needed. */
  getAccessToken(clientId: string, clientSecret: string): Promise<string>;
  /** Drop cached token(s); omit `clientId` to clear everything. */
  clear(clientId?: string): void;
  /** Whether a non-expired token is cached for `clientId`. */
  isCached(clientId: string): boolean;
}

interface CacheEntry {
  accessToken: string;
  expiresAt: number;
}

interface OAuthResponse {
  accessToken?: string;
  expireIn?: number;
}

/** Create an isolated token manager (its own cache, fetch, and clock). */
export function createTokenManager(
  opts: TokenManagerOptions = {},
): TokenManager {
  const now = opts.now ?? ((): number => Date.now());
  const cache = new Map<string, CacheEntry>();

  async function getAccessToken(
    clientId: string,
    clientSecret: string,
  ): Promise<string> {
    const t = now();
    const cached = cache.get(clientId);
    if (cached && cached.expiresAt > t + TOKEN_REFRESH_BUFFER) {
      return cached.accessToken;
    }

    const resp = await fetchWithTimeout(
      OAUTH_URL,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ appKey: clientId, appSecret: clientSecret }),
      },
      { fetchFn: opts.fetchFn, timeoutMs: TOKEN_REQUEST_TIMEOUT },
    );

    if (!resp.ok) {
      // Do not echo the body verbatim into a widely-logged string without care;
      // OAuth error bodies do not contain secrets, so a status + body is fine,
      // and the logger still redacts defensively.
      const text = await resp.text();
      throw new Error(
        `Failed to get DingTalk access token: HTTP ${resp.status} - ${text}`,
      );
    }

    const data = await readJsonBody<OAuthResponse>(resp);
    if (!data.accessToken) {
      throw new Error("DingTalk OAuth response missing accessToken");
    }

    const expiresAt = now() + (data.expireIn ?? 0) * 1000;
    cache.set(clientId, { accessToken: data.accessToken, expiresAt });
    return data.accessToken;
  }

  return {
    getAccessToken,
    clear(clientId?: string): void {
      if (clientId) cache.delete(clientId);
      else cache.clear();
    },
    isCached(clientId: string): boolean {
      const entry = cache.get(clientId);
      if (!entry) return false;
      return entry.expiresAt > now() + TOKEN_REFRESH_BUFFER;
    },
  };
}
