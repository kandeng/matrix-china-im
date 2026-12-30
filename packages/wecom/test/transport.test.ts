import { once } from "node:events";
import type { AddressInfo } from "node:net";

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";

import {
  createWsTransport,
  type WecomTransport,
  type WecomTransportStatus,
  type WSClientLike,
} from "../src/transport.js";
import type { WecomWsFrame } from "../src/types.js";
import type { WecomCredentials } from "../src/config.js";
import { WSClient as MockWSClient, resetMockSdkBehavior } from "./helpers/test-sdk-mock.js";

/** Poll `cond` until true or the timeout elapses. */
async function waitFor(
  cond: () => boolean,
  timeoutMs = 2_000,
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (cond()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("timed out waiting for condition");
}

interface Harness {
  url: string;
  received: WecomWsFrame[];
  push(frame: unknown): void;
  client(): WebSocket | undefined;
  close(): Promise<void>;
}

/**
 * A loopback WeCom gateway: echoes a success receipt (matching `req_id`) for
 * every request frame so the mock client's pending promises resolve, and can push
 * `aibot_msg_callback` / `aibot_event_callback` frames at the client.
 */
async function startHarness(): Promise<Harness> {
  const server = new WebSocketServer({ port: 0 });
  await once(server, "listening");
  const received: WecomWsFrame[] = [];

  server.on("connection", (socket) => {
    socket.on("message", (raw) => {
      const frame = JSON.parse(raw.toString()) as WecomWsFrame;
      received.push(frame);
      const cmd = String(frame.cmd ?? "");
      if (
        !cmd ||
        cmd === "aibot_msg_callback" ||
        cmd === "aibot_event_callback"
      ) {
        return;
      }
      let body: unknown;
      if (cmd === "aibot_upload_media_init") body = { upload_id: "up-1" };
      else if (cmd === "aibot_upload_media_finish") {
        body = { media_id: "media-xyz", created_at: 123 };
      }
      socket.send(
        JSON.stringify({
          cmd,
          headers: { req_id: frame.headers?.req_id },
          errcode: 0,
          errmsg: "ok",
          body,
        }),
      );
    });
  });

  const { port } = server.address() as AddressInfo;
  return {
    url: `ws://127.0.0.1:${port}`,
    received,
    push(frame) {
      const c = [...server.clients][0];
      c?.send(JSON.stringify(frame));
    },
    client() {
      return [...server.clients][0];
    },
    async close() {
      for (const c of server.clients) c.terminate();
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    },
  };
}

function makeCredentials(wsUrl: string): WecomCredentials {
  return {
    mode: "ws",
    botId: "bot-1",
    secret: "secret-1",
    token: "",
    encodingAESKey: "",
    receiveId: "",
    wsUrl,
  };
}

/** Inject the mock client (heartbeat off to avoid dangling timers). */
function mockClientFactory(creds: WecomCredentials): WSClientLike {
  return new MockWSClient({
    botId: creds.botId,
    secret: creds.secret,
    wsUrl: creds.wsUrl,
    heartbeatInterval: 0,
  });
}

describe("createWsTransport", () => {
  let harness: Harness;
  let transport: WecomTransport;
  let statuses: WecomTransportStatus[];

  beforeEach(async () => {
    harness = await startHarness();
    statuses = [];
    transport = createWsTransport({
      credentials: makeCredentials(harness.url),
      clientFactory: mockClientFactory,
    });
    transport.onStatus((s) => statuses.push(s));
  });

  afterEach(async () => {
    try {
      transport.disconnect();
    } catch {
      // ignore
    }
    resetMockSdkBehavior();
    await harness.close();
  });

  it("subscribes and reports connected -> authenticated", async () => {
    transport.connect();
    await waitFor(() => statuses.some((s) => s.state === "authenticated"));
    expect(statuses.some((s) => s.state === "connected")).toBe(true);
    expect(harness.received.some((f) => f.cmd === "aibot_subscribe")).toBe(true);
    await waitFor(() => transport.isConnected());
    expect(transport.isConnected()).toBe(true);
  });

  it("fans out an inbound message callback", async () => {
    const messages: WecomWsFrame[] = [];
    transport.onMessage((f) => messages.push(f));
    transport.connect();
    await waitFor(() => statuses.some((s) => s.state === "authenticated"));

    harness.push({
      cmd: "aibot_msg_callback",
      headers: { req_id: "req-1" },
      body: {
        msgid: "m1",
        chattype: "single",
        from: { userid: "u1" },
        msgtype: "text",
        text: { content: "hi" },
      },
    });

    await waitFor(() => messages.length === 1);
    expect(messages[0].cmd).toBe("aibot_msg_callback");
    expect(messages[0].body).toMatchObject({ msgid: "m1" });
  });

  it("fans out an inbound event callback", async () => {
    const events: WecomWsFrame[] = [];
    transport.onEvent((f) => events.push(f));
    transport.connect();
    await waitFor(() => statuses.some((s) => s.state === "authenticated"));

    harness.push({
      cmd: "aibot_event_callback",
      headers: { req_id: "req-2" },
      body: {
        msgid: "e1",
        chattype: "single",
        from: { userid: "u1" },
        msgtype: "event",
        event: { eventtype: "enter_chat" },
      },
    });

    await waitFor(() => events.length === 1);
    expect(events[0].cmd).toBe("aibot_event_callback");
  });

  it("sends an in-turn reply and resolves with the receipt", async () => {
    transport.connect();
    await waitFor(() => statuses.some((s) => s.state === "authenticated"));

    const resp = await transport.reply({
      cmd: "aibot_respond_msg",
      headers: { req_id: "req-reply" },
      body: { msgtype: "stream", stream: { id: "s1", finish: true, content: "done" } },
    });

    expect(resp.errcode).toBe(0);
    const sent = harness.received.find(
      (f) => f.cmd === "aibot_respond_msg" && f.headers?.req_id === "req-reply",
    );
    expect(sent).toBeTruthy();
    expect(sent?.body).toMatchObject({ msgtype: "stream" });
  });

  it("rejects a reply frame with no req_id", async () => {
    transport.connect();
    await waitFor(() => statuses.some((s) => s.state === "authenticated"));
    await expect(
      transport.reply({ cmd: "aibot_respond_msg", body: {} }),
    ).rejects.toThrow(/missing req_id/);
  });

  it("sends a proactive markdown message", async () => {
    transport.connect();
    await waitFor(() => statuses.some((s) => s.state === "authenticated"));

    const resp = await transport.sendMessage("chat-1", {
      msgtype: "markdown",
      markdown: { content: "hello" },
    });
    expect(resp.errcode).toBe(0);

    const sent = harness.received.find((f) => f.cmd === "aibot_send_msg");
    expect(sent?.body).toEqual({
      chatid: "chat-1",
      msgtype: "markdown",
      markdown: { content: "hello" },
    });
  });

  it("uploads media then sends a native media message", async () => {
    transport.connect();
    await waitFor(() => statuses.some((s) => s.state === "authenticated"));

    const up = await transport.uploadMedia(Uint8Array.from([1, 2, 3]), {
      type: "image",
      filename: "a.png",
    });
    expect(up.media_id).toBe("media-xyz");
    expect(
      harness.received.some((f) => f.cmd === "aibot_upload_media_init"),
    ).toBe(true);
    expect(
      harness.received.some((f) => f.cmd === "aibot_upload_media_finish"),
    ).toBe(true);

    const resp = await transport.sendMediaMessage("chat-1", "image", "media-xyz");
    expect(resp.errcode).toBe(0);
    const mediaSend = harness.received.find(
      (f) =>
        f.cmd === "aibot_send_msg" &&
        (f.body as { msgtype?: string })?.msgtype === "image",
    );
    expect((mediaSend?.body as { image?: unknown }).image).toEqual({
      media_id: "media-xyz",
    });
  });

  it("downloads raw media bytes via the client", async () => {
    transport.connect();
    await waitFor(() => statuses.some((s) => s.state === "authenticated"));

    const dl = await transport.downloadFile("https://files.example/a/b.png");
    expect(dl.buffer.toString("utf8")).toBe(
      "downloaded:https://files.example/a/b.png",
    );
    expect(dl.filename).toBe("b.png");
  });

  it("reports disconnected and clears isConnected on disconnect", async () => {
    transport.connect();
    await waitFor(() => statuses.some((s) => s.state === "authenticated"));
    expect(transport.isConnected()).toBe(true);

    transport.disconnect();
    await waitFor(() => !transport.isConnected());
    expect(transport.isConnected()).toBe(false);
    await waitFor(() => statuses.some((s) => s.state === "disconnected"));
  });
});
