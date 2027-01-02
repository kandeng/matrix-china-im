/**
 * Hub Relay logger.
 *
 * Self-contained (core exports no logger). Its one security-critical job is secret
 * redaction: the relay holds a Client-Server **access token** and talks to Synapse
 * with `Authorization: Bearer ...`, and NONE of it may reach logs (design01.md
 * I.3 / design02 Part J "ids only, never secrets"). Every line passes through
 * {@link redactSecrets}.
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
 * of a larger key (e.g. `accessToken`, `access_token`). Bare `key`/`token`-adjacent
 * ids like `correlation_id` are NOT secret and stay readable.
 */
const SENSITIVE_KEYS =
  "secret|clientsecret|appsecret|access_token|accesstoken|refresh_token|refreshtoken|password|passwd|pwd|authorization|auth|cookie|credential|credentials|apikey|api_key|api-key|private_key|privatekey|signature";

const KEY = `[A-Za-z0-9_.-]*(?:${SENSITIVE_KEYS})[A-Za-z0-9_.-]*`;

// key/value in either `k=v`, `k: v`, or JSON `"k":"v"` form.
const PAIR_RE = new RegExp(
  `("?)\\b(${KEY})\\b\\1(\\s*[:=]\\s*)("(?:[^"\\\\]|\\\\.)*"|'[^']*'|[^\\s,;}&]+)`,
  "gi",
);

const BEARER_RE = /(bearer\s+)[^\s,;}&]+/gi;

// An `Authorization` header value may be `<scheme> <secret>`; consume scheme+secret
// as one value so the token cannot leak past the generic pair rule.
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

/** Default Hub Relay logger instance. */
export const relayLogger = createLogger("hub-relay");
