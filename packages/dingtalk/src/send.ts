/**
 * DingTalk outbound text (markdown) send.
 *
 * Ported from openclaw-china `extensions/dingtalk/src/send.ts` (MIT, version
 * 2026.3.9-1); see /THIRD_PARTY_NOTICES.txt and /vendor/UPSTREAM.md. Two
 * deliberate changes from upstream:
 *   1. REBRAND — the default markdown title was the vendor product name; it is
 *      now "Matrix China".
 *   2. `fetch`, the token manager, and the clock are injected so the send path is
 *      unit-testable offline against recorded fixtures (design.md Part L).
 *
 * DingTalk robot messages are markdown (`msgKey: sampleMarkdown`); the message
 * body is a JSON-encoded `{title, text}` in `msgParam`. Direct (1:1) messages go
 * to `/v1.0/robot/oToMessages/batchSend` keyed by userId; group messages go to
 * `/v1.0/robot/groupMessages/send` keyed by openConversationId.
 */
import {
  DINGTALK_API_BASE,
  fetchWithTimeout,
  readJsonBody,
  REQUEST_TIMEOUT,
  type FetchFn,
} from "./http.js";
import type { TokenManager } from "./token.js";
import type { DingtalkCredentials } from "./config.js";
import type { DingtalkSendResult } from "./types.js";

/** Default markdown card title (REBRANDED from the upstream vendor name). */
export const DEFAULT_MARKDOWN_TITLE = "Matrix China";

/** DingTalk markdown msgKey for a text/markdown robot message. */
const SAMPLE_MARKDOWN_KEY = "sampleMarkdown";

/** Max characters kept from the first line when deriving a title. */
const TITLE_MAX = 20;

export interface SendTextDeps {
  tokens: TokenManager;
  fetchFn?: FetchFn | undefined;
  /** Injectable clock for the deterministic messageId fallback. */
  now?: (() => number) | undefined;
}

export interface SendTextParams {
  creds: DingtalkCredentials;
  /** Target: a userId (direct) or an openConversationId (group). */
  to: string;
  chatType: "direct" | "group";
  /** Markdown body. */
  text: string;
  /** Optional markdown title; derived from `text` when omitted. */
  title?: string | undefined;
}

/** Response shape of the batchSend / groupMessages/send endpoints. */
interface SendResponse {
  processQueryKey?: string;
  invalidStaffIdList?: string[];
  flowControlledStaffIdList?: string[];
}

/**
 * Derive a short markdown title from the first non-empty line of `text`.
 * Leading markdown punctuation (`#`, `*`, `>`, `-`, whitespace) is stripped and
 * the result truncated to 20 chars; falls back to `defaultTitle` when empty.
 */
export function extractTitle(text: string, defaultTitle: string): string {
  const firstLine =
    text
      .split("\n")
      .map((l) => l.trim())
      .find((l) => l.length > 0) ?? "";
  const stripped = firstLine.replace(/^[#*\s\->]+/, "").trim();
  if (stripped.length === 0) return defaultTitle;
  return stripped.slice(0, TITLE_MAX);
}

/**
 * Send a markdown text message to a direct user or a group conversation.
 *
 * @throws Error on missing credentials, an HTTP failure, or when the target user
 *   is rejected by DingTalk (`invalidStaffIdList`).
 */
export async function sendMessageDingtalk(
  params: SendTextParams,
  deps: SendTextDeps,
): Promise<DingtalkSendResult> {
  const { creds, to, chatType, text } = params;
  const now = deps.now ?? ((): number => Date.now());

  if (!creds.clientId || !creds.clientSecret) {
    throw new Error(
      "DingTalk credentials not configured (clientId, clientSecret required)",
    );
  }
  if (!to) {
    throw new Error("DingTalk send target ('to') must be a non-empty id");
  }

  const accessToken = await deps.tokens.getAccessToken(
    creds.clientId,
    creds.clientSecret,
  );
  const title = params.title ?? extractTitle(text, DEFAULT_MARKDOWN_TITLE);
  const msgParam = JSON.stringify({ title, text });

  const isGroup = chatType === "group";
  const url = isGroup
    ? `${DINGTALK_API_BASE}/v1.0/robot/groupMessages/send`
    : `${DINGTALK_API_BASE}/v1.0/robot/oToMessages/batchSend`;

  const body: Record<string, unknown> = {
    robotCode: creds.clientId,
    msgKey: SAMPLE_MARKDOWN_KEY,
    msgParam,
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
      `DingTalk ${isGroup ? "group" : "direct"} send failed: HTTP ${resp.status} - ${errorText}`,
    );
  }

  const data = await readJsonBody<SendResponse>(resp);

  // Direct batch-send reports per-user rejections even on HTTP 200.
  if (!isGroup && data.invalidStaffIdList && data.invalidStaffIdList.length > 0) {
    throw new Error(
      `DingTalk rejected recipient(s): ${data.invalidStaffIdList.join(", ")}`,
    );
  }

  const prefix = isGroup ? "gm" : "dm";
  return {
    messageId: data.processQueryKey ?? `${prefix}_${now()}`,
    conversationId: to,
  };
}
