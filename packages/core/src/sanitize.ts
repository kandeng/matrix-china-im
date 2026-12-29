/**
 * AMSS SANITIZE-* : normalization of remote-supplied strings at ingress.
 * Applies to conversationName, senderName, room name/topic, ghost display_name.
 */

export interface SanitizeOptions {
  /** SANITIZE-4 length cap (characters). */
  maxLength: number;
  /** SANITIZE-6 prefix-spoofing guard (strip `[`/`]`). */
  guardPrefix: boolean;
  /** SANITIZE-5 HTML-escape for `format:`-HTML bodies. */
  htmlEscape: boolean;
  /** SANITIZE-7 value used when the result is empty. */
  emptyFallback: string;
}

const DEFAULTS: SanitizeOptions = {
  maxLength: 100,
  guardPrefix: false,
  htmlEscape: false,
  emptyFallback: "",
};

// SANITIZE-1: C0 (00-1F), DEL + C1 (7F-9F), and bidi overrides.
const CONTROL = /[\u0000-\u001F\u007F-\u009F]/g;
const BIDI = /[\u202A-\u202E\u2066-\u2069]/g;
// SANITIZE-6: the reserved outbound prefix delimiter is `[name]: ` (TEXT-4).
const BRACKETS = /[[\]]/g;
// SANITIZE-2: collapse whitespace runs.
const WS = /\s+/g;

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Normalize a remote-supplied string per AMSS SANITIZE-1..7.
 * Pure and deterministic; asserted by the shared conformance fixtures.
 */
export function sanitizeRemoteString(
  raw: string,
  opts: Partial<SanitizeOptions> = {},
): string {
  const o: SanitizeOptions = { ...DEFAULTS, ...opts };
  let s = raw;
  s = s.replace(BIDI, ""); // SANITIZE-1
  s = s.replace(CONTROL, ""); // SANITIZE-1
  s = s.normalize("NFKC"); // SANITIZE-3
  s = s.replace(WS, " ").trim(); // SANITIZE-2
  if (o.guardPrefix) s = s.replace(BRACKETS, "").trim(); // SANITIZE-6
  if (s.length > o.maxLength) {
    s = s.slice(0, Math.max(0, o.maxLength - 1)) + "\u2026"; // SANITIZE-4
  }
  if (s.length === 0) s = o.emptyFallback; // SANITIZE-7
  if (o.htmlEscape) s = escapeHtml(s); // SANITIZE-5
  return s;
}
