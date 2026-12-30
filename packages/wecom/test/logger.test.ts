import { describe, it, expect } from "vitest";
import { createLogger, redactSecrets } from "../src/logger.js";

describe("redactSecrets", () => {
  it("masks JSON secret values but keeps the key", () => {
    const out = redactSecrets('{"secret":"abc123","chatid":"wrXYZ"}');
    expect(out).not.toContain("abc123");
    expect(out).toContain('"secret":"***"');
    expect(out).toContain('"chatid":"wrXYZ"'); // non-sensitive preserved
  });

  it("masks key=value and key: value forms", () => {
    expect(redactSecrets("secret=hunter2")).toBe("secret=***");
    expect(redactSecrets("token: s3cr3t")).toBe("token: ***");
  });

  it("masks the WeCom encodingAESKey and per-message aeskey", () => {
    expect(redactSecrets("encodingAESKey=QUJDREVG")).toBe("encodingAESKey=***");
    const out = redactSecrets("media aeskey: 12345678901234567890123456789012 ok");
    expect(out).not.toContain("12345678901234567890123456789012");
    expect(out).toContain("aeskey: ***");
    expect(out).toContain("ok");
  });

  it("masks Authorization bearer/basic tokens fully", () => {
    const bearer = redactSecrets("Authorization: Bearer xyz789");
    expect(bearer).not.toContain("xyz789");
    const basic = redactSecrets("Authorization: Basic dXNlcjpwYXNz");
    expect(basic).not.toContain("dXNlcjpwYXNz");
  });

  it("leaves ordinary text untouched", () => {
    const msg = "connected to chat wrXYZ with 3 members";
    expect(redactSecrets(msg)).toBe(msg);
  });

  it("is idempotent", () => {
    const once = redactSecrets("secret=hunter2");
    expect(redactSecrets(once)).toBe(once);
  });
});

describe("createLogger", () => {
  function sink() {
    const lines: string[] = [];
    const errs: string[] = [];
    return {
      lines,
      errs,
      log: (l: string) => lines.push(l),
      error: (l: string) => errs.push(l),
    };
  }

  it("honours the level threshold", () => {
    const s = sink();
    const log = createLogger("wc", { level: "warn", log: s.log, error: s.error });
    log.debug("d");
    log.info("i");
    log.warn("w");
    log.error("e");
    expect(s.lines).toHaveLength(0); // debug+info suppressed
    expect(s.errs).toHaveLength(2); // warn+error emitted to the error sink
  });

  it("redacts secrets in emitted lines", () => {
    const s = sink();
    const log = createLogger("wc", { level: "info", log: s.log, error: s.error });
    log.info("subscribing secret=supersecret ok");
    expect(s.lines[0]).not.toContain("supersecret");
    expect(s.lines[0]).toContain("secret=***");
  });

  it("routes info to log and error to the error sink", () => {
    const s = sink();
    const log = createLogger("wc", { log: s.log, error: s.error });
    log.info("hello");
    log.error("boom");
    expect(s.lines.some((l) => l.includes("hello"))).toBe(true);
    expect(s.errs.some((l) => l.includes("boom"))).toBe(true);
  });

  it("derives a child scope", () => {
    const s = sink();
    const log = createLogger("wc", { log: s.log, error: s.error }).child("ws");
    log.info("hi");
    expect(s.lines[0]).toContain("wc:ws");
  });
});
