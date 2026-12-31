import { describe, expect, it } from "vitest";
import {
  parseArgs,
  buildRegistrationYaml,
  createDingtalkRuntime,
  dingtalkPortalConfig,
  dingtalkLoginNotice,
} from "../src/main.js";
import { createDingtalkAdapter } from "../src/adapter.js";
import { DEFAULT_DINGTALK_BRIDGE_CONFIG, type DingtalkBridgeConfig } from "../src/config.js";
import { makeFakeTransport } from "./helpers/fake-transport.js";
import { ADAPTER } from "../src/index.js";
import { FakeMatrixClient, MemoryMappingStore } from "@matrix-china-im/core";
import type { TokenManager } from "../src/token.js";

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

const NOW = 1_700_000_000_000;
const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

function baseConfig(over: Partial<DingtalkBridgeConfig> = {}): DingtalkBridgeConfig {
  return { ...DEFAULT_DINGTALK_BRIDGE_CONFIG, clientId: "robot-app", clientSecret: "secret", ...over };
}

describe("dingtalk boot: parseArgs", () => {
  it("defaults to the DingTalk port and localhost homeserver", () => {
    const opts = parseArgs([]);
    expect(opts.port).toBe(ADAPTER.port);
    expect(opts.homeserver).toBe("localhost");
    expect(opts.generateRegistration).toBe(false);
  });

  it("parses flags", () => {
    const opts = parseArgs([
      "serve",
      "--port",
      "9300",
      "--homeserver",
      "example.com",
      "--registration",
      "/tmp/dt.yaml",
    ]);
    expect(opts).toMatchObject({
      serve: true,
      port: 9300,
      homeserver: "example.com",
      registrationPath: "/tmp/dt.yaml",
    });
  });
});

describe("dingtalk boot: buildRegistrationYaml", () => {
  it("emits the DingTalk AS id, sender_localpart, and @dt_ ghost namespace", () => {
    const yaml = buildRegistrationYaml({
      platform: "dingtalk",
      url: "http://127.0.0.1:9003",
      asToken: "as-tok",
      hsToken: "hs-tok",
    });
    expect(yaml).toContain("id: matrix-china-dingtalk");
    expect(yaml).toContain("sender_localpart: matrix-china-dingtalk");
    expect(yaml).toContain("url: http://127.0.0.1:9003");
    expect(yaml).toContain('regex: "@dt_.*"');
  });

  it("portal config carries the DingTalk AS bot MXID", () => {
    expect(dingtalkPortalConfig("localhost").asBotMxid).toBe("@matrix-china-dingtalk:localhost");
  });
});

describe("dingtalk boot: dingtalkLoginNotice (I.11 credential-based login, M6)", () => {
  it("is always an m.notice reporting the live connection state (NOTICE-1)", () => {
    const online = dingtalkLoginNotice("dingtalk", true);
    expect(online.msgtype).toBe("m.notice");
    expect(online.body).toContain("online");
    expect(online.body).toContain("DINGTALK_CLIENT_ID");
    const offline = dingtalkLoginNotice("dingtalk", false);
    expect(offline.msgtype).toBe("m.notice");
    expect(offline.body).toContain("offline");
  });

  it("declines a platform this bridge does not manage", () => {
    const out = dingtalkLoginNotice("wecom", true);
    expect(out.msgtype).toBe("m.notice");
    expect(out.body).toContain('does not manage the "wecom" platform');
  });
});

describe("dingtalk boot: runtime integration (real adapter + fake transport, no Synapse)", () => {
  it("inbound: a stream message provisions a portal + ghost and emits into Matrix", async () => {
    const transport = makeFakeTransport();
    const adapter = createDingtalkAdapter(baseConfig(), {
      log: SILENT_LOG as never,
      tokens: TOKENS,
      now: () => NOW,
      transportFactory: () => transport,
    });
    const store = new MemoryMappingStore();
    const client = new FakeMatrixClient().withRoomId("!p:localhost");
    const runtime = createDingtalkRuntime({
      adapter,
      client,
      store,
      registration: { hsToken: "hs" },
      homeserver: "localhost",
      now: () => NOW,
    });

    await runtime.start(0);
    transport.push({
      messageId: "stream-1",
      data: JSON.stringify({
        conversationType: "1",
        conversationId: "conv-dm-1",
        senderStaffId: "staff-1",
        senderNick: "Alice",
        msgtype: "text",
        text: { content: "hello dingtalk" },
      }),
    });
    await flush();
    await runtime.tick();

    expect(store.getPortalByRemote("dingtalk", "conv-dm-1")?.matrixRoomId).toBe("!p:localhost");
    expect(store.getGhost("dingtalk", "staff-1")?.matrixUserId).toBe("@dt_staff-1:localhost");
    const send = client.calls().find((c) => c.kind === "sendEvent");
    expect(send).toMatchObject({
      roomId: "!p:localhost",
      sender: "@dt_staff-1:localhost",
      content: { msgtype: "m.text", body: "hello dingtalk" },
    });

    await runtime.stop();
  });

  it("outbound: an admitted transaction is mapped and enqueued into the FIFO outbox", async () => {
    const transport = makeFakeTransport();
    const adapter = createDingtalkAdapter(baseConfig(), {
      log: SILENT_LOG as never,
      tokens: TOKENS,
      transportFactory: () => transport,
    });
    const store = new MemoryMappingStore();
    store.upsertPortal({
      platform: "dingtalk",
      remoteConversationId: "conv-dm-1",
      matrixRoomId: "!p:localhost",
      createdAt: 0,
    });
    const client = new FakeMatrixClient();
    const runtime = createDingtalkRuntime({
      adapter,
      client,
      store,
      registration: { hsToken: "hs" },
      homeserver: "localhost",
      now: () => 0,
    });

    const report = runtime.runner.process("txn-1", "hs", {
      events: [
        {
          eventId: "$in1",
          type: "m.room.message",
          roomId: "!p:localhost",
          sender: "@operator:localhost",
          content: { msgtype: "m.text", body: "from matrix" },
        },
      ],
    });
    expect(report).toMatchObject({ admitted: 1 });

    await runtime.settle();
    const due = store.outboxDue(0, 10);
    expect(due).toHaveLength(1);
    const payload = JSON.parse(due[0]!.payloadJson) as { text?: string; remoteConversationId?: string };
    expect(payload).toMatchObject({ text: "from matrix", remoteConversationId: "conv-dm-1" });
  });
});
