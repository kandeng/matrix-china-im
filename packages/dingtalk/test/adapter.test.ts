import { describe, it, expect } from "vitest";
import { createDingtalkAdapter } from "../src/adapter.js";
import {
  DEFAULT_DINGTALK_BRIDGE_CONFIG,
  type DingtalkBridgeConfig,
} from "../src/config.js";
import { makeFakeFetch, jsonResponse } from "./helpers/fake-fetch.js";
import { makeFakeTransport } from "./helpers/fake-transport.js";
import type { TokenManager } from "../src/token.js";
import type { AdapterStatus, InboundMessage } from "@matrix-china-im/core";

const TOKENS: TokenManager = {
  getAccessToken: async () => "tok-adapter",
  clear() {},
  isCached: () => false,
};

const SILENT_LOG = {
  debug() {},
  info() {},
  warn() {},
  error() {},
  child() {
    return SILENT_LOG;
  },
};

function baseConfig(
  over: Partial<DingtalkBridgeConfig> = {},
): DingtalkBridgeConfig {
  return {
    ...DEFAULT_DINGTALK_BRIDGE_CONFIG,
    clientId: "robot-app",
    clientSecret: "secret",
    ...over,
  };
}

describe("createDingtalkAdapter capabilities", () => {
  it("reflects config (cards, maxMediaBytes, stream, no replies)", () => {
    const adapter = createDingtalkAdapter(
      baseConfig({ enableAICard: true, maxFileSizeMB: 20 }),
      { log: SILENT_LOG as never, tokens: TOKENS },
    );
    expect(adapter.platform).toBe("dingtalk");
    expect(adapter.capabilities).toEqual({
      group: true,
      media: true,
      replies: false,
      cards: true,
      maxMediaBytes: 20 * 1024 * 1024,
      transport: "stream",
    });
  });
});

describe("createDingtalkAdapter lifecycle", () => {
  it("does not connect without credentials", async () => {
    let factoryCalls = 0;
    const adapter = createDingtalkAdapter(
      { ...DEFAULT_DINGTALK_BRIDGE_CONFIG, clientId: "", clientSecret: "" },
      {
        log: SILENT_LOG as never,
        tokens: TOKENS,
        transportFactory: () => {
          factoryCalls += 1;
          return makeFakeTransport();
        },
      },
    );
    const statuses: AdapterStatus[] = [];
    adapter.on("status", (s) => statuses.push(s));
    await adapter.start(); // must not throw
    expect(factoryCalls).toBe(0);
    expect(adapter.getStatus().connected).toBe(false);
    expect(adapter.getStatus().lastError).toContain("clientId/clientSecret");
    expect(statuses.at(-1)?.connected).toBe(false);
  });

  it("connects, reports status, and disconnects on stop", async () => {
    const transport = makeFakeTransport();
    const adapter = createDingtalkAdapter(baseConfig(), {
      log: SILENT_LOG as never,
      tokens: TOKENS,
      transportFactory: () => transport,
    });
    await adapter.start();
    expect(transport.connectCalls).toBe(1);
    expect(adapter.getStatus().connected).toBe(true);
    expect(adapter.getStatus().accounts).toBe(1);
    await adapter.stop();
    expect(transport.disconnectCalls).toBe(1);
    expect(adapter.getStatus().connected).toBe(false);
    expect(adapter.getStatus().accounts).toBe(0);
  });

  it("records a connect failure in status without throwing", async () => {
    const transport = makeFakeTransport();
    transport.connect = async () => {
      throw new Error("gateway down");
    };
    const adapter = createDingtalkAdapter(baseConfig(), {
      log: SILENT_LOG as never,
      tokens: TOKENS,
      transportFactory: () => transport,
    });
    await adapter.start();
    expect(adapter.getStatus().connected).toBe(false);
    expect(adapter.getStatus().lastError).toBe("gateway down");
  });

  it("send before start is a clean non-retriable failure", async () => {
    const adapter = createDingtalkAdapter(baseConfig(), {
      log: SILENT_LOG as never,
      tokens: TOKENS,
      transportFactory: () => makeFakeTransport(),
    });
    const res = await adapter.send({
      platform: "dingtalk",
      remoteConversationId: "user:u1",
      senderDisplayName: "Bot",
      text: "hi",
    });
    expect(res).toEqual({ ok: false, retriable: false, errorCode: "not_started" });
  });

  it("drops a malformed payload without emitting or crashing", async () => {
    const transport = makeFakeTransport();
    const adapter = createDingtalkAdapter(baseConfig(), {
      log: SILENT_LOG as never,
      tokens: TOKENS,
      transportFactory: () => transport,
    });
    const messages: InboundMessage[] = [];
    adapter.on("message", (m) => messages.push(m));
    await adapter.start();
    transport.push({ messageId: "bad", data: "{not json" });
    await new Promise((r) => setTimeout(r, 0));
    expect(messages).toHaveLength(0);
    expect(transport.acked).toEqual(["bad"]); // still ACKed to stop retries
  });
});

describe("createDingtalkAdapter outbound send", () => {
  it("delegates to the outbound sender (direct markdown)", async () => {
    const fake = makeFakeFetch(((url: string): Response => {
      if (url.includes("/v1.0/robot/oToMessages/batchSend")) {
        return jsonResponse(200, { processQueryKey: "pqk-1" });
      }
      return jsonResponse(404, {});
    }) as never);
    const transport = makeFakeTransport();
    const adapter = createDingtalkAdapter(baseConfig(), {
      fetchFn: fake.fetchFn,
      log: SILENT_LOG as never,
      tokens: TOKENS,
      transportFactory: () => transport,
    });
    await adapter.start();
    const res = await adapter.send({
      platform: "dingtalk",
      remoteConversationId: "user:u1",
      senderDisplayName: "Bot",
      text: "hello there",
    });
    expect(res).toEqual({ ok: true, retriable: false, remoteMessageId: "pqk-1" });
    const call = fake.calls.find((c) =>
      c.url.includes("/v1.0/robot/oToMessages/batchSend"),
    );
    expect(call?.headers["x-acs-dingtalk-access-token"]).toBe("tok-adapter");
    const body = JSON.parse(call?.body as string) as Record<string, unknown>;
    expect(body.robotCode).toBe("robot-app");
    expect(body.userIds).toEqual(["u1"]);
    expect(JSON.parse(body.msgParam as string)).toEqual({
      title: "hello there",
      text: "hello there",
    });
  });
});
