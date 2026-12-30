import { describe, it, expect } from "vitest";
import {
  DEFAULT_DINGTALK_BRIDGE_CONFIG,
  DINGTALK_ENV,
  groupModeFromConfig,
  isConfigured,
  loadDingtalkConfigFromEnv,
  maxMediaBytes,
  resolveDingtalkCredentials,
} from "../src/config.js";

describe("config defaults", () => {
  it("carries the transport knobs the bridge relies on", () => {
    expect(DEFAULT_DINGTALK_BRIDGE_CONFIG.textChunkLimit).toBe(4000);
    expect(DEFAULT_DINGTALK_BRIDGE_CONFIG.maxFileSizeMB).toBe(100);
    expect(DEFAULT_DINGTALK_BRIDGE_CONFIG.requireMention).toBe(true);
    expect(DEFAULT_DINGTALK_BRIDGE_CONFIG.inboundQueueMax).toBe(1000);
    expect(DEFAULT_DINGTALK_BRIDGE_CONFIG.inboundOverflowPolicy).toBe(
      "drop_oldest",
    );
    expect(DEFAULT_DINGTALK_BRIDGE_CONFIG.keepAlive).toBe(true);
    expect(DEFAULT_DINGTALK_BRIDGE_CONFIG.autoReconnect).toBe(true);
  });

  it("returns defaults for an empty environment", () => {
    const cfg = loadDingtalkConfigFromEnv({});
    expect(cfg.enabled).toBe(true);
    expect(cfg.clientId).toBe("");
    expect(cfg.clientSecret).toBe("");
    expect(cfg.textChunkLimit).toBe(4000);
    expect(cfg.inboundMedia.keepDays).toBe(7);
  });
});

describe("loadDingtalkConfigFromEnv", () => {
  it("reads credentials and scalar overrides", () => {
    const cfg = loadDingtalkConfigFromEnv({
      [DINGTALK_ENV.clientId]: "  app-key  ",
      [DINGTALK_ENV.clientSecret]: "app-secret",
      [DINGTALK_ENV.textChunkLimit]: "2000",
      [DINGTALK_ENV.maxFileSizeMB]: "20",
      [DINGTALK_ENV.requireMention]: "false",
      [DINGTALK_ENV.enabled]: "off",
    });
    expect(cfg.clientId).toBe("app-key"); // trimmed
    expect(cfg.clientSecret).toBe("app-secret");
    expect(cfg.textChunkLimit).toBe(2000);
    expect(cfg.maxFileSizeMB).toBe(20);
    expect(cfg.requireMention).toBe(false);
    expect(cfg.enabled).toBe(false);
  });

  it("falls back on invalid enum and int values", () => {
    const cfg = loadDingtalkConfigFromEnv({
      [DINGTALK_ENV.dmPolicy]: "nonsense",
      [DINGTALK_ENV.inboundOverflowPolicy]: "bogus",
      [DINGTALK_ENV.textChunkLimit]: "not-a-number",
    });
    expect(cfg.dmPolicy).toBe("open");
    expect(cfg.inboundOverflowPolicy).toBe("drop_oldest");
    expect(cfg.textChunkLimit).toBe(4000);
  });

  it("parses comma-separated allow-lists", () => {
    const cfg = loadDingtalkConfigFromEnv({
      [DINGTALK_ENV.allowFrom]: "u1, u2 ,, u3",
      [DINGTALK_ENV.groupAllowFrom]: "g1,g2",
    });
    expect(cfg.allowFrom).toEqual(["u1", "u2", "u3"]);
    expect(cfg.groupAllowFrom).toEqual(["g1", "g2"]);
  });

  it("accepts a valid enum override", () => {
    const cfg = loadDingtalkConfigFromEnv({
      [DINGTALK_ENV.groupPolicy]: "disabled",
      [DINGTALK_ENV.dmPolicy]: "allowlist",
    });
    expect(cfg.groupPolicy).toBe("disabled");
    expect(cfg.dmPolicy).toBe("allowlist");
  });
});

describe("credential resolution", () => {
  it("returns undefined unless both halves are present", () => {
    expect(resolveDingtalkCredentials({ clientId: "", clientSecret: "" })).toBe(
      undefined,
    );
    expect(
      resolveDingtalkCredentials({ clientId: "a", clientSecret: "  " }),
    ).toBe(undefined);
    expect(isConfigured({ clientId: "a", clientSecret: "" })).toBe(false);
  });

  it("returns trimmed credentials when configured", () => {
    const creds = resolveDingtalkCredentials({
      clientId: " key ",
      clientSecret: " secret ",
    });
    expect(creds).toEqual({ clientId: "key", clientSecret: "secret" });
    expect(isConfigured({ clientId: "key", clientSecret: "secret" })).toBe(true);
  });
});

describe("core-facing derivations", () => {
  it("maps requireMention onto the core GroupMode", () => {
    expect(groupModeFromConfig({ requireMention: true })).toBe("mention-only");
    expect(groupModeFromConfig({ requireMention: false })).toBe("all");
  });

  it("converts the MB cap into bytes for core MediaConfig", () => {
    expect(maxMediaBytes({ maxFileSizeMB: 100 })).toBe(100 * 1024 * 1024);
    expect(maxMediaBytes({ maxFileSizeMB: 1 })).toBe(1_048_576);
  });
});
