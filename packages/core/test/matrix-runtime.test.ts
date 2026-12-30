import { describe, it, expect } from "vitest";
import { createBridgeRuntime } from "../src/matrix/runtime.js";
import { FakeMatrixClient } from "../src/matrix/client.js";
import type { MatrixEvent } from "../src/matrix/appservice.js";
import { MemoryMappingStore } from "../src/memory-store.js";
import type {
  AdapterCapabilities,
  AdapterStatus,
  InboundMessage,
  OutboundMessage,
  Platform,
  RemoteAdapter,
  SendResult,
} from "../src/types.js";

const CAPS: AdapterCapabilities = {
  group: true,
  media: true,
  replies: true,
  cards: false,
  maxMediaBytes: 25 * 1024 * 1024,
  transport: "websocket",
};

/** In-memory RemoteAdapter that records sends and can emit inbound messages. */
class FakeAdapter implements RemoteAdapter {
  readonly platform: Platform = "wecom";
  readonly capabilities: AdapterCapabilities = CAPS;
  readonly sent: OutboundMessage[] = [];
  started = false;
  stopped = false;
  result: SendResult = { ok: true, retriable: false, remoteMessageId: "r1" };
  private messageHandlers: Array<(m: InboundMessage) => void> = [];

  async start(): Promise<void> {
    this.started = true;
  }
  async stop(): Promise<void> {
    this.stopped = true;
  }
  on(event: "message", handler: (m: InboundMessage) => void): void;
  on(event: "status", handler: (s: AdapterStatus) => void): void;
  on(event: "message" | "status", handler: ((m: InboundMessage) => void) | ((s: AdapterStatus) => void)): void {
    if (event === "message") this.messageHandlers.push(handler as (m: InboundMessage) => void);
  }
  async send(out: OutboundMessage): Promise<SendResult> {
    this.sent.push(out);
    return this.result;
  }
  getStatus(): AdapterStatus {
    return { connected: this.started, accounts: 1 };
  }
  emit(m: InboundMessage): void {
    for (const h of this.messageHandlers) h(m);
  }
}

function makeRuntime() {
  const store = new MemoryMappingStore();
  const client = new FakeMatrixClient().withRoomId("!p:localhost");
  const adapter = new FakeAdapter();
  const runtime = createBridgeRuntime({
    adapter,
    client,
    store,
    receiver: { hsToken: "hs-secret", platform: "wecom", homeserver: "localhost" },
    now: () => 0,
    rng: () => 0.5,
  });
  return { store, client, adapter, runtime };
}

describe("BridgeRuntime end-to-end (offline, fakes)", () => {
  it("inbound: an adapter message provisions a portal + ghost and emits into Matrix", async () => {
    const { store, client, adapter, runtime } = makeRuntime();
    adapter.emit({
      platform: "wecom",
      remoteConversationId: "conv1",
      conversationName: "Alice",
      isGroup: false,
      remoteSenderId: "alice",
      senderName: "Alice",
      remoteMessageId: "m1",
      timestamp: 0,
      text: "hello world",
    });
    await runtime.tick();

    expect(store.getPortalByRemote("wecom", "conv1")?.matrixRoomId).toBe("!p:localhost");
    const send = client.calls().find((c) => c.kind === "sendEvent");
    expect(send).toMatchObject({
      roomId: "!p:localhost",
      sender: "@wc_alice:localhost",
      content: { msgtype: "m.text", body: "hello world" },
    });
  });

  it("outbound: a Synapse transaction is filtered, mapped, and drained to the adapter", async () => {
    const { store, adapter, runtime } = makeRuntime();
    // Seed the portal so the transaction resolves to a bridged room.
    store.upsertPortal({
      platform: "wecom",
      remoteConversationId: "conv1",
      matrixRoomId: "!p:localhost",
      createdAt: 0,
    });

    const event: MatrixEvent = {
      eventId: "$in1",
      type: "m.room.message",
      roomId: "!p:localhost",
      sender: "@operator:localhost",
      content: { msgtype: "m.text", body: "reply from matrix" },
    };
    const report = runtime.runner.process("txn-1", "hs-secret", { events: [event] });
    expect(report).toMatchObject({ admitted: 1, skipped: 0 });

    await runtime.tick();
    expect(adapter.sent).toHaveLength(1);
    expect(adapter.sent[0]).toMatchObject({
      platform: "wecom",
      remoteConversationId: "conv1",
      text: "reply from matrix",
    });
  });

  it("outbound loop-guard: an event from our own ghost namespace is skipped", async () => {
    const { store, adapter, runtime } = makeRuntime();
    store.upsertPortal({
      platform: "wecom",
      remoteConversationId: "conv1",
      matrixRoomId: "!p:localhost",
      createdAt: 0,
    });
    const report = runtime.runner.process("txn-2", "hs-secret", {
      events: [
        {
          eventId: "$echo",
          type: "m.room.message",
          roomId: "!p:localhost",
          sender: "@wc_alice:localhost",
          content: { msgtype: "m.text", body: "echo" },
        },
      ],
    });
    expect(report).toMatchObject({ admitted: 0, skipped: 1 });
    await runtime.tick();
    expect(adapter.sent).toHaveLength(0);
  });

  it("rejects a transaction with a bad hs_token (403 semantics)", async () => {
    const { runtime } = makeRuntime();
    const report = runtime.runner.process("txn-3", "wrong-token", { events: [] });
    expect(report.rejected).toBe("bad_token");
  });

  it("start/stop drive the adapter and the receiver lifecycle", async () => {
    const { adapter, runtime } = makeRuntime();
    const port = await runtime.start(0);
    expect(port).toBeGreaterThan(0);
    expect(adapter.started).toBe(true);
    await runtime.stop();
    expect(adapter.stopped).toBe(true);
  });
});
