import { afterEach, describe, expect, it } from "vitest";
import { createWecomAdapter } from "../src/adapter.js";
import {
  DEFAULT_WECOM_BRIDGE_CONFIG,
  type WecomBridgeConfig,
} from "../src/config.js";
import { makeFakeTransport } from "./helpers/fake-transport.js";
import { clearWecomWebhookTargets, type WecomWebhookTarget } from "../src/webhook.js";
import {
  clearOutboundReplyState,
  registerResponseUrl,
} from "../src/outbound-reply.js";
import { clearWecomWsReplyContextsForAccount } from "../src/reply-context.js";
import type { AdapterStatus, InboundMessage } from "@matrix-china-im/core";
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

function wsConfig(over: Partial<WecomBridgeConfig> = {}): WecomBridgeConfig {
  return {
    ...DEFAULT_WECOM_BRIDGE_CONFIG,
    mode: "ws",
    botId: "bot-1",
    secret: "sec-1",
    ...over,
  };
}

function webhookConfig(over: Partial<WecomBridgeConfig> = {}): WecomBridgeConfig {
  return {
    ...DEFAULT_WECOM_BRIDGE_CONFIG,
    mode: "webhook",
    token: "tok",
    encodingAESKey: "abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG",
    webhookPath: "/hook",
    ...over,
  };
}

function msgFrame(body: unknown, reqId = "req-1"): WecomWsFrame {
  return { cmd: "aibot_msg_callback", headers: { req_id: reqId }, body };
}

const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

afterEach(() => {
  clearWecomWebhookTargets();
  clearOutboundReplyState();
  clearWecomWsReplyContextsForAccount("default");
});

describe("createWecomAdapter capabilities", () => {
  it("reflects WeCom capabilities (group/media/replies/cards, 10MB, websocket)", () => {
    const adapter = createWecomAdapter(wsConfig(), {
      log: SILENT_LOG as never,
      transportFactory: () => makeFakeTransport(),
    });
    expect(adapter.platform).toBe("wecom");
    expect(adapter.capabilities).toEqual({
      group: true,
      media: true,
      replies: true,
      cards: true,
      maxMediaBytes: 10 * 1024 * 1024,
      transport: "websocket",
    });
  });
});

describe("createWecomAdapter ws lifecycle", () => {
  it("does not connect without credentials", async () => {
    let factoryCalls = 0;
    const adapter = createWecomAdapter(
      { ...DEFAULT_WECOM_BRIDGE_CONFIG, mode: "ws", botId: "", secret: "" },
      {
        log: SILENT_LOG as never,
        transportFactory: () => {
          factoryCalls += 1;
          return makeFakeTransport();
        },
      },
    );
    const statuses: AdapterStatus[] = [];
    adapter.on("status", (s) => statuses.push(s));
    await adapter.start();
    expect(factoryCalls).toBe(0);
    expect(adapter.getStatus().connected).toBe(false);
    expect(adapter.getStatus().lastError).toContain("credentials");
    expect(statuses.at(-1)?.connected).toBe(false);
  });

  it("connects, reports status, and disconnects on stop", async () => {
    const transport = makeFakeTransport();
    const adapter = createWecomAdapter(wsConfig(), {
      log: SILENT_LOG as never,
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

  it("tracks connection state from transport status events", async () => {
    const transport = makeFakeTransport();
    const adapter = createWecomAdapter(wsConfig(), {
      log: SILENT_LOG as never,
      transportFactory: () => transport,
    });
    const statuses: AdapterStatus[] = [];
    adapter.on("status", (s) => statuses.push(s));
    await adapter.start();
    transport.pushStatus({ state: "disconnected", reason: "gone" });
    expect(adapter.getStatus().connected).toBe(false);
    expect(adapter.getStatus().lastError).toBe("gone");
    transport.pushStatus({ state: "authenticated" });
    expect(adapter.getStatus().connected).toBe(true);
    expect(statuses.length).toBeGreaterThanOrEqual(3);
  });

  it("send before start is a clean non-retriable failure", async () => {
    const adapter = createWecomAdapter(wsConfig(), {
      log: SILENT_LOG as never,
      transportFactory: () => makeFakeTransport(),
    });
    const res = await adapter.send({
      platform: "wecom",
      remoteConversationId: "u1",
      senderDisplayName: "Bot",
      text: "hi",
    });
    expect(res).toEqual({ ok: false, retriable: false, errorCode: "not_started" });
  });

  it("ignores a non-callback ws frame without emitting", async () => {
    const transport = makeFakeTransport();
    const adapter = createWecomAdapter(wsConfig(), {
      log: SILENT_LOG as never,
      transportFactory: () => transport,
    });
    const messages: InboundMessage[] = [];
    adapter.on("message", (m) => messages.push(m));
    await adapter.start();
    transport.pushMessage({ cmd: "ping", headers: { req_id: "x" } });
    await flush();
    expect(messages).toHaveLength(0);
  });
});

describe("createWecomAdapter ws inbound", () => {
  it("emits a normalized direct-text message", async () => {
    const transport = makeFakeTransport();
    const adapter = createWecomAdapter(wsConfig(), {
      log: SILENT_LOG as never,
      now: () => NOW,
      transportFactory: () => transport,
    });
    const messages: InboundMessage[] = [];
    adapter.on("message", (m) => messages.push(m));
    await adapter.start();
    transport.pushMessage(
      msgFrame({
        msgid: "m1",
        chattype: "single",
        from: { userid: "u1", name: "Alice" },
        msgtype: "text",
        text: { content: "  hello  " },
        create_time: NOW,
      }),
    );
    await flush();
    expect(messages).toHaveLength(1);
    expect(messages[0]).toEqual({
      platform: "wecom",
      remoteConversationId: "u1",
      conversationName: "Alice",
      isGroup: false,
      remoteSenderId: "u1",
      senderName: "Alice",
      remoteMessageId: "m1",
      timestamp: NOW,
      text: "hello",
    });
  });

  it("de-duplicates a repeated msgid", async () => {
    const transport = makeFakeTransport();
    const adapter = createWecomAdapter(wsConfig(), {
      log: SILENT_LOG as never,
      now: () => NOW,
      transportFactory: () => transport,
    });
    const messages: InboundMessage[] = [];
    adapter.on("message", (m) => messages.push(m));
    await adapter.start();
    const body = {
      msgid: "dup",
      chattype: "single",
      from: { userid: "u1", name: "Alice" },
      msgtype: "text",
      text: { content: "once" },
      create_time: NOW,
    };
    transport.pushMessage(msgFrame(body, "r1"));
    transport.pushMessage(msgFrame(body, "r2"));
    await flush();
    expect(messages).toHaveLength(1);
  });

  it("denies a group message without a mention when requireMention is on", async () => {
    const transport = makeFakeTransport();
    const adapter = createWecomAdapter(wsConfig({ requireMention: true }), {
      log: SILENT_LOG as never,
      now: () => NOW,
      transportFactory: () => transport,
    });
    const messages: InboundMessage[] = [];
    adapter.on("message", (m) => messages.push(m));
    await adapter.start();
    transport.pushMessage(
      msgFrame({
        msgid: "g1",
        chattype: "group",
        chatid: "chat-g",
        from: { userid: "u2", name: "Bob" },
        msgtype: "text",
        text: { content: "not for the bot" },
        create_time: NOW,
      }),
    );
    await flush();
    expect(messages).toHaveLength(0);
  });

  it("delegates a proactive send to the outbound sender", async () => {
    const transport = makeFakeTransport();
    transport.sendResponse = { errcode: 0, errmsg: "ok", body: { msgid: "sent-1" } };
    const adapter = createWecomAdapter(wsConfig(), {
      log: SILENT_LOG as never,
      transportFactory: () => transport,
    });
    await adapter.start();
    const res = await adapter.send({
      platform: "wecom",
      remoteConversationId: "u1",
      senderDisplayName: "Bot",
      text: "hello there",
    });
    expect(res.ok).toBe(true);
    expect(transport.sent.length).toBe(1);
    expect(transport.sent[0]?.chatId).toBe("u1");
    expect(transport.sent[0]?.body).toMatchObject({ msgtype: "markdown" });
  });
});

describe("createWecomAdapter webhook mode", () => {
  it("registers a webhook target and connects on start", async () => {
    const registered: WecomWebhookTarget[] = [];
    let unregistered = 0;
    const adapter = createWecomAdapter(webhookConfig(), {
      log: SILENT_LOG as never,
      webhookRegistrar: (target) => {
        registered.push(target);
        return () => {
          unregistered += 1;
        };
      },
    });
    await adapter.start();
    expect(registered).toHaveLength(1);
    expect(registered[0]?.path).toBe("/hook");
    expect(adapter.getStatus().connected).toBe(true);
    await adapter.stop();
    expect(unregistered).toBe(1);
    expect(adapter.getStatus().connected).toBe(false);
  });

  it("delivers a proactive send to the stored response_url", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fakeFetch = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return { ok: true, status: 200 } as Response;
    }) as unknown as typeof fetch;

    const adapter = createWecomAdapter(webhookConfig(), {
      log: SILENT_LOG as never,
      fetchFn: fakeFetch,
      webhookRegistrar: () => () => {},
    });
    await adapter.start();
    registerResponseUrl({
      accountId: "default",
      to: "u1",
      responseUrl: "https://example.test/reply",
    });
    const res = await adapter.send({
      platform: "wecom",
      remoteConversationId: "u1",
      senderDisplayName: "Bot",
      text: "hi via webhook",
    });
    expect(res).toEqual({ ok: true, retriable: false });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://example.test/reply");
    expect(JSON.parse(calls[0]?.init.body as string)).toEqual({
      msgtype: "markdown",
      markdown: { content: "hi via webhook" },
    });
  });

  it("fails a webhook send cleanly when no response_url is stored", async () => {
    const adapter = createWecomAdapter(webhookConfig(), {
      log: SILENT_LOG as never,
      fetchFn: (async () => ({ ok: true, status: 200 }) as Response) as never,
      webhookRegistrar: () => () => {},
    });
    await adapter.start();
    const res = await adapter.send({
      platform: "wecom",
      remoteConversationId: "nobody",
      senderDisplayName: "Bot",
      text: "hi",
    });
    expect(res).toEqual({
      ok: false,
      retriable: false,
      errorCode: "no_response_url",
    });
  });
});
