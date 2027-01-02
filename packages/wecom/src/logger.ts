/**
 * WeCom bridge logger.
 *
 * Replaces the upstream dependency on `@openclaw-china/shared`'s logger with a
 * small self-contained implementation. Its one security-critical job is secret
 * redaction: WeCom traffic carries the AI-bot `secret`, the webhook `token`, the
 * `encodingAESKey`, and per-message media `aeskey` values, and NONE of them may
 * reach logs (design.md I.3). Every emitted line is passed through `redactSecrets`.
 */

/** Severity levels, ordered. */
export type LogLevel = "debug" | "info" | "warn" | "error";

export interface LoggerOptions {
  /** Minimum level to emit (default "info"). */
  level?: LogLevel;
  /** Sink for debug/info lines (default: stdout). */
  log?: (line: string) => void;
  /** Sink for warn/error lines (default: stderr). */
  error?: (line: string) => void;
  /** Clock injection for deterministic tests. */
  now?: () => number;
}

export interface Logger {
  debug(msg: string): void;
  info(msg: string): void;
  warn(msg: string): void;
  error(msg: string): void;
  /** Derive a child logger with an extended scope. */
  child(subScope: string): Logger;
}

const LEVEL_ORDER: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

/**
 * Substrings that mark a key as secret-bearing. Matched case-insensitively as part
 * of a larger key (e.g. `encodingAESKey`, `aeskey`, `botSecret`). Bare `key` is
 * intentionally excluded to avoid over-redaction (e.g. `reqKey`).
 */
const SENSITIVE_KEYS =
  "secret|botsecret|clientsecret|appsecret|encodingaeskey|aeskey|access_token|accesstoken|refresh_token|refreshtoken|token|password|passwd|pwd|authorization|auth|cookie|credential|credentials|apikey|api_key|api-key|private_key|privatekey|signature";

const KEY = `[A-Za-z0-9_.-]*(?:${SENSITIVE_KEYS})[A-Za-z0-9_.-]*`;

// key/value in either `k=v`, `k: v`, or JSON `"k":"v"` form; the value is captured
// as a quoted string or a bare run of non-delimiter characters.
const PAIR_RE = new RegExp(
  `("?)\\b(${KEY})\\b\\1(\\s*[:=]\\s*)("(?:[^"\\\\]|\\\\.)*"|'[^']*'|[^\\s,;}&]+)`,
  "gi",
);

const BEARER_RE = /(bearer\s+)[^\s,;}&]+/gi;

// An `Authorization` header value may be `<scheme> <secret>` (e.g. `Bearer xyz`,
// `Basic base64==`); consume the optional scheme plus the secret as one value so
// the token cannot leak past the generic pair rule (which stops at whitespace).
const HEADER_RE = /(authorization\s*[:=]\s*)(?:[a-z0-9.-]+\s+)?[^\s,;}&]+/gi;

/**
 * Mask secret values in an arbitrary string. Pure and idempotent; the shape of the
 * surrounding text is preserved so logs stay readable.
 */
export function redactSecrets(input: string): string {
  let out = input.replace(HEADER_RE, "$1***");
  out = out.replace(BEARER_RE, "$1***");
  out = out.replace(
    PAIR_RE,
    (_m, quote: string, key: string, sep: string) =>
      `${quote}${key}${quote}${sep}${quote}***${quote}`,
  );
  return out;
}

/**
 * Create a scoped logger. `opts` is captured so children inherit the same sinks,
 * level, and clock.
 */
export function createLogger(scope: string, opts: LoggerOptions = {}): Logger {
  const level = opts.level ?? "info";
  const threshold = LEVEL_ORDER[level];
  const log = opts.log ?? ((line: string) => process.stdout.write(line + "\n"));
  const error =
    opts.error ?? ((line: string) => process.stderr.write(line + "\n"));
  const now = opts.now ?? (() => Date.now());

  function emit(lvl: LogLevel, msg: string): void {
    if (LEVEL_ORDER[lvl] < threshold) return;
    const line = `${new Date(now()).toISOString()} [${lvl.toUpperCase()}] ${scope}: ${redactSecrets(msg)}`;
    if (lvl === "warn" || lvl === "error") error(line);
    else log(line);
  }

  return {
    debug: (msg) => emit("debug", msg),
    info: (msg) => emit("info", msg),
    warn: (msg) => emit("warn", msg),
    error: (msg) => emit("error", msg),
    child: (subScope) => createLogger(`${scope}:${subScope}`, opts),
  };
}

/** Default WeCom logger instance. */
export const wecomLogger = createLogger("wecom");
