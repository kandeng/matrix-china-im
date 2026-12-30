import { describe, it, expect } from "vitest";
import { createLogger, redactSecrets } from "../src/logger.js";

describe("redactSecrets", () => {
  it("masks JSON secret values but keeps the key", () => {
    const out = redactSecrets('{"accessToken":"abc123","expireIn":7200}');
    expect(out).not.toContain("abc123");
    expect(out).toContain('"accessToken":"***"');
    expect(out).toContain('"expireIn":7200'); // non-sensitive preserved
  });

  it("masks key=value and key: value forms", () => {
    expect(redactSecrets("clientSecret=hunter2")).toBe("clientSecret=***");
    expect(redactSecrets("password: s3cr3t")).toBe("password: ***");
  });

  it("masks the DingTalk access-token header", () => {
    const out = redactSecrets("x-acs-dingtalk-access-token: TOK_999 sent");
    expect(out).not.toContain("TOK_999");
    expect(out).toContain("***");
    expect(out).toContain("sent");
  });

  it("masks Authorization bearer/basic tokens fully", () => {
    const bearer = redactSecrets("Authorization: Bearer xyz789");
    expect(bearer).not.toContain("xyz789");
    const basic = redactSecrets("Authorization: Basic dXNlcjpwYXNz");
    expect(basic).not.toContain("dXNlcjpwYXNz");
  });

  it("leaves ordinary text untouched", () => {
    const msg = "connected to conversation cid123 with 3 members";
    expect(redactSecrets(msg)).toBe(msg);
  });

  it("is idempotent", () => {
    const once = redactSecrets("clientSecret=hunter2");
    expect(redactSecrets(once)).toBe(once);
  });
});

describe("createLogger", () => {
  function sink() {
    const lines: string[] = [];
    const errs: string[] = [];
    return { lines, errs, log: (l: string) => lines.push(l), error: (l: string) => errs.push(l) };
  }

  it("honours the level threshold", () => {
    const s = sink();
    const log = createLogger("dt", { level: "warn", log: s.log, error: s.error });
    log.debug("d");
    log.info("i");
    log.warn("w");
    log.error("e");
    expect(s.lines).toHaveLength(0); // debug+info suppressed
    expect(s.errs).toHaveLength(2); // warn+error emitted to the error sink
  });

  it("redacts secrets in emitted lines", () => {
    const s = sink();
    const log = createLogger("dt", { level: "info", log: s.log, error: s.error });
    log.info("token refresh clientSecret=supersecret ok");
    expect(s.lines[0]).not.toContain("supersecret");
    expect(s.lines[0]).toContain("clientSecret=***");
  });

  it("routes info to log and error to the error sink", () => {
    const s = sink();
    const log = createLogger("dt", { log: s.log, error: s.error });
    log.info("hello");
    log.error("boom");
    expect(s.lines.some((l) => l.includes("hello"))).toBe(true);
    expect(s.errs.some((l) => l.includes("boom"))).toBe(true);
  });

  it("derives a child scope", () => {
    const s = sink();
    const log = createLogger("dt", { log: s.log, error: s.error }).child("stream");
    log.info("hi");
    expect(s.lines[0]).toContain("dt:stream");
  });
});
