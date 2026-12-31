import { afterEach, describe, expect, it } from "vitest";
import {
  parseArgs,
  buildRegistrationYaml,
  createWecomRuntime,
  wecomPortalConfig,
  wecomLoginNotice,
} from "../src/main.js";
import { createWecomAdapter } from "../src/adapter.js";
import { DEFAULT_WECOM_BRIDGE_CONFIG, type WecomBridgeConfig } from "../src/config.js";
import { makeFakeTransport } from "./helpers/fake-transport.js";
import { clearWecomWsReplyContextsForAccount } from "../src/reply-context.js";
import { ADAPTER } from "../src/index.js";
import { FakeMatrixClient } from "@matrix-china-im/core";
import { MemoryMappingStore } from "@matrix-china-im/core";
import type { WecomWsFrame } from "../src/types.js";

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

function wsConfig(over: Partial<WecomBridgeConfig> = {}): WecomBridgeConfig {
  return { ...DEFAULT_WECOM_BRIDGE_CONFIG, mode: "ws", botId: "bot-1", secret: "sec-1", ...over };
}

function msgFrame(body: unknown, reqId = "req-1"): WecomWsFrame {
  return { cmd: "aibot_msg_callback", headers: { req_id: reqId }, body };
}

afterEach(() => {
  clearWecomWsReplyContextsForAccount("default");
});

describe("wecom boot: parseArgs", () => {
  it("defaults to the WeCom port and localhost homeserver", () => {
    const opts = parseArgs([]);
    expect(opts.port).toBe(ADAPTER.port);
    expect(opts.homeserver).toBe("localhost");
    expect(opts.generateRegistration).toBe(false);
  });

  it("parses flags", () => {
    const opts = parseArgs([
      "--generate-registration",
      "--port",
      "9100",
      "--homeserver",
      "example.com",
      "--homeserver-url",
      "http://127.0.0.1:8008",
      "--registration",
      "/tmp/reg.yaml",
      "--store",
      "/tmp/wecom.db",
    ]);
    expect(opts).toMatchObject({
      generateRegistration: true,
      port: 9100,
      homeserver: "example.com",
      homeserverUrl: "http://127.0.0.1:8008",
      registrationPath: "/tmp/reg.yaml",
      storePath: "/tmp/wecom.db",
    });
  });
});

describe("wecom boot: buildRegistrationYaml", () => {
  it("emits the WeCom AS id, sender_localpart, and @wc_ ghost namespace", () => {
    const yaml = buildRegistrationYaml({
      platform: "wecom",
      url: "http://127.0.0.1:9002",
      asToken: "as-tok",
      hsToken: "hs-tok",
    });
    expect(yaml).toContain("id: matrix-china-wecom");
    expect(yaml).toContain("sender_localpart: matrix-china-wecom");
    expect(yaml).toContain("url: http://127.0.0.1:9002");
    expect(yaml).toContain('as_token: "as-tok"');
    expect(yaml).toContain('hs_token: "hs-tok"');
    expect(yaml).toContain('regex: "@wc_.*"');
  });

  it("portal config carries the WeCom AS bot MXID", () => {
    expect(wecomPortalConfig("localhost").asBotMxid).toBe("@matrix-china-wecom:localhost");
  });
});

describe("wecom boot: wecomLoginNotice (I.11 credential-based login, M6)", () => {
  it("is always an m.notice reporting the live connection state (NOTICE-1)", () => {
    const online = wecomLoginNotice("wecom", true);
    expect(online.msgtype).toBe("m.notice");
    expect(online.body).toContain("online");
    expect(online.body).toContain("WECOM_BOT_ID");
    const offline = wecomLoginNotice("wecom", false);
    expect(offline.msgtype).toBe("m.notice");
    expect(offline.body).toContain("offline");
  });

  it("declines a platform this bridge does not manage", () => {
    const out = wecomLoginNotice("dingtalk", true);
    expect(out.msgtype).toBe("m.notice");
    expect(out.body).toContain('does not manage the "dingtalk" platform');
  });
});

describe("wecom boot: runtime integration (real adapter + fake transport, no Synapse)", () => {
  it("inbound: a WS message frame provisions a portal + ghost and emits into Matrix", async () => {
    const transport = makeFakeTransport();
    const adapter = createWecomAdapter(wsConfig(), {
      log: SILENT_LOG as never,
      now: () => NOW,
      transportFactory: () => transport,
    });
    const store = new MemoryMappingStore();
    const client = new FakeMatrixClient().withRoomId("!p:localhost");
    const runtime = createWecomRuntime({
      adapter,
      client,
      store,
      registration: { hsToken: "hs" },
      homeserver: "localhost",
      now: () => NOW,
    });

    await runtime.start(0);
    transport.pushMessage(
      msgFrame({
        msgid: "m1",
        chattype: "single",
        from: { userid: "u1", name: "Alice" },
        msgtype: "text",
        text: { content: "hello bridge" },
        create_time: NOW,
      }),
    );
    await flush();
    await runtime.tick();

    expect(store.getPortalByRemote("wecom", "u1")?.matrixRoomId).toBe("!p:localhost");
    expect(store.getGhost("wecom", "u1")?.matrixUserId).toBe("@wc_u1:localhost");
    const send = client.calls().find((c) => c.kind === "sendEvent");
    expect(send).toMatchObject({
      roomId: "!p:localhost",
      sender: "@wc_u1:localhost",
      content: { msgtype: "m.text", body: "hello bridge" },
    });

    await runtime.stop();
  });

  it("outbound: an admitted transaction is mapped and enqueued into the FIFO outbox", async () => {
    const transport = makeFakeTransport();
    const adapter = createWecomAdapter(wsConfig(), {
      log: SILENT_LOG as never,
      now: () => NOW,
      transportFactory: () => transport,
    });
    const store = new MemoryMappingStore();
    store.upsertPortal({
      platform: "wecom",
      remoteConversationId: "u1",
      matrixRoomId: "!p:localhost",
      createdAt: 0,
    });
    const client = new FakeMatrixClient();
    const runtime = createWecomRuntime({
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

    // Settle the async map + enqueue without draining (avoids ws send prerequisites).
    await runtime.settle();
    const due = store.outboxDue(0, 10);
    expect(due).toHaveLength(1);
    const payload = JSON.parse(due[0]!.payloadJson) as { text?: string; remoteConversationId?: string };
    expect(payload).toMatchObject({ text: "from matrix", remoteConversationId: "u1" });
  });
});
