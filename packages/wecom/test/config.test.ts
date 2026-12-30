import { describe, it, expect } from "vitest";
import {
  DEFAULT_WECOM_BRIDGE_CONFIG,
  DEFAULT_WECOM_WS_URL,
  WECOM_ENV,
  groupModeFromConfig,
  isConfigured,
  loadWecomConfigFromEnv,
  maxMediaBytes,
  resolveWecomCredentials,
} from "../src/config.js";

describe("config defaults", () => {
  it("carries the transport knobs the bridge relies on", () => {
    expect(DEFAULT_WECOM_BRIDGE_CONFIG.mode).toBe("ws");
    expect(DEFAULT_WECOM_BRIDGE_CONFIG.wsUrl).toBe(DEFAULT_WECOM_WS_URL);
    expect(DEFAULT_WECOM_BRIDGE_CONFIG.heartbeatIntervalMs).toBe(30_000);
    expect(DEFAULT_WECOM_BRIDGE_CONFIG.reconnectInitialDelayMs).toBe(1_000);
    expect(DEFAULT_WECOM_BRIDGE_CONFIG.reconnectMaxDelayMs).toBe(30_000);
    expect(DEFAULT_WECOM_BRIDGE_CONFIG.textChunkLimit).toBe(2000);
    expect(DEFAULT_WECOM_BRIDGE_CONFIG.maxFileSizeMB).toBe(10);
    expect(DEFAULT_WECOM_BRIDGE_CONFIG.requireMention).toBe(true);
    expect(DEFAULT_WECOM_BRIDGE_CONFIG.inboundQueueMax).toBe(1000);
    expect(DEFAULT_WECOM_BRIDGE_CONFIG.inboundOverflowPolicy).toBe(
      "drop_oldest",
    );
  });

  it("returns defaults for an empty environment", () => {
    const cfg = loadWecomConfigFromEnv({});
    expect(cfg.enabled).toBe(true);
    expect(cfg.mode).toBe("ws");
    expect(cfg.botId).toBe("");
    expect(cfg.secret).toBe("");
    expect(cfg.wsUrl).toBe(DEFAULT_WECOM_WS_URL);
    expect(cfg.inboundMedia.keepDays).toBe(7);
  });
});

describe("loadWecomConfigFromEnv", () => {
  it("reads credentials and scalar overrides", () => {
    const cfg = loadWecomConfigFromEnv({
      [WECOM_ENV.mode]: "webhook",
      [WECOM_ENV.botId]: "  bot-1  ",
      [WECOM_ENV.secret]: "sec",
      [WECOM_ENV.token]: "tok",
      [WECOM_ENV.encodingAESKey]: "aeskey",
      [WECOM_ENV.textChunkLimit]: "1500",
      [WECOM_ENV.maxFileSizeMB]: "5",
      [WECOM_ENV.requireMention]: "false",
      [WECOM_ENV.enabled]: "off",
    });
    expect(cfg.mode).toBe("webhook");
    expect(cfg.botId).toBe("bot-1"); // trimmed
    expect(cfg.secret).toBe("sec");
    expect(cfg.token).toBe("tok");
    expect(cfg.encodingAESKey).toBe("aeskey");
    expect(cfg.textChunkLimit).toBe(1500);
    expect(cfg.maxFileSizeMB).toBe(5);
    expect(cfg.requireMention).toBe(false);
    expect(cfg.enabled).toBe(false);
  });

  it("falls back on invalid enum and int values", () => {
    const cfg = loadWecomConfigFromEnv({
      [WECOM_ENV.mode]: "carrier-pigeon",
      [WECOM_ENV.dmPolicy]: "nonsense",
      [WECOM_ENV.inboundOverflowPolicy]: "bogus",
      [WECOM_ENV.textChunkLimit]: "not-a-number",
    });
    expect(cfg.mode).toBe("ws");
    expect(cfg.dmPolicy).toBe("open");
    expect(cfg.inboundOverflowPolicy).toBe("drop_oldest");
    expect(cfg.textChunkLimit).toBe(2000);
  });

  it("parses comma-separated allow-lists", () => {
    const cfg = loadWecomConfigFromEnv({
      [WECOM_ENV.allowFrom]: "u1, u2 ,, u3",
      [WECOM_ENV.groupAllowFrom]: "g1,g2",
    });
    expect(cfg.allowFrom).toEqual(["u1", "u2", "u3"]);
    expect(cfg.groupAllowFrom).toEqual(["g1", "g2"]);
  });

  it("accepts valid enum overrides", () => {
    const cfg = loadWecomConfigFromEnv({
      [WECOM_ENV.groupPolicy]: "disabled",
      [WECOM_ENV.dmPolicy]: "allowlist",
      [WECOM_ENV.wsImageReplyMode]: "markdown-url",
    });
    expect(cfg.groupPolicy).toBe("disabled");
    expect(cfg.dmPolicy).toBe("allowlist");
    expect(cfg.wsImageReplyMode).toBe("markdown-url");
  });
});

describe("credential resolution", () => {
  const base = {
    mode: "ws" as const,
    botId: "",
    secret: "",
    token: "",
    encodingAESKey: "",
    receiveId: "",
    wsUrl: "",
  };

  it("ws mode requires botId + secret", () => {
    expect(resolveWecomCredentials({ ...base })).toBe(undefined);
    expect(
      resolveWecomCredentials({ ...base, botId: "b", secret: "  " }),
    ).toBe(undefined);
    const creds = resolveWecomCredentials({ ...base, botId: " b ", secret: " s " });
    expect(creds).toMatchObject({ mode: "ws", botId: "b", secret: "s" });
    expect(creds?.wsUrl).toBe(DEFAULT_WECOM_WS_URL); // blank -> default
  });

  it("webhook mode requires token + encodingAESKey", () => {
    expect(
      resolveWecomCredentials({ ...base, mode: "webhook", token: "t" }),
    ).toBe(undefined);
    const creds = resolveWecomCredentials({
      ...base,
      mode: "webhook",
      token: "t",
      encodingAESKey: "k",
      receiveId: "r",
    });
    expect(creds).toMatchObject({
      mode: "webhook",
      token: "t",
      encodingAESKey: "k",
      receiveId: "r",
    });
  });

  it("isConfigured tracks the active mode", () => {
    expect(isConfigured({ ...base })).toBe(false);
    expect(isConfigured({ ...base, botId: "b", secret: "s" })).toBe(true);
    expect(isConfigured({ ...base, mode: "webhook", botId: "b", secret: "s" })).toBe(
      false,
    );
  });
});

describe("core-facing derivations", () => {
  it("maps requireMention onto the core GroupMode", () => {
    expect(groupModeFromConfig({ requireMention: true })).toBe("mention-only");
    expect(groupModeFromConfig({ requireMention: false })).toBe("all");
  });

  it("converts the MB cap into bytes for core MediaConfig", () => {
    expect(maxMediaBytes({ maxFileSizeMB: 10 })).toBe(10 * 1024 * 1024);
    expect(maxMediaBytes({ maxFileSizeMB: 1 })).toBe(1_048_576);
  });
});
