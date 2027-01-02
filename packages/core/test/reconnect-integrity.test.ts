/**
 * M8 Batch B — reconnect-without-corruption runtime verifier (design.md M8,
 * D.3.1 catch-up, H.4 dedup, Part L offline verifier).
 *
 * The conformance family (`test/fixtures/reconnect/basic.json`) proves the pure
 * DEDUP-1 simulation is byte-identical across both cores. This test proves the
 * SAME guarantee holds end-to-end through a real {@link BridgeRuntime} composed
 * over a **durable** {@link SqliteMappingStore} that is closed and reopened to
 * simulate a bridge restart after an adapter disconnect:
 *
 *   1. Pre-disconnect: two remote messages provision one portal + ghost and emit
 *      two timeline events; the outbound FIFO holds enqueued sends.
 *   2. Restart: the runtime is stopped and the store closed, then a fresh runtime
 *      reopens the SAME database file (WAL) — portals, dedup marks, event
 *      mappings and the outbox all survive.
 *   3. Reconnect: the adapter replays the two already-relayed messages (the
 *      disconnect gap) plus one genuinely new message. DEDUP-1 drops the replays
 *      (exactly-once relay), the portal is NOT duplicated, and the durable outbox
 *      still drains in per-conversation FIFO order.
 *
 * Everything side-effecting is injected (client, store, adapter, clock, RNG), so
 * this runs hermetically in CI with no live homeserver.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBridgeRuntime, type BridgeRuntime } from "../src/matrix/runtime.js";
import { FakeMatrixClient, type Call } from "../src/matrix/client.js";
import { SqliteMappingStore } from "../src/sqlite-store.js";
import { DEFAULT_PORTAL_CONFIG, type PortalConfig } from "../src/provisioning.js";
import type {
  AdapterCapabilities,
  AdapterStatus,
  InboundMessage,
  OutboundMessage,
  Platform,
  RemoteAdapter,
  SendResult,
} from "../src/types.js";

const PLATFORM: Platform = "wecom";
const HOMESERVER = "localhost";
const HS_TOKEN = "hs-secret";
const ROOM = "!portal:localhost";
const AS_BOT = "@matrix-china-wecom:localhost";

const CAPS: AdapterCapabilities = {
  group: true,
  media: true,
  replies: true,
  cards: false,
  maxMediaBytes: 25 * 1024 * 1024,
  transport: "websocket",
};

const PORTAL_CONFIG: PortalConfig = {
  ...DEFAULT_PORTAL_CONFIG,
  homeserver: HOMESERVER,
  bridgeVersion: "0.0.0",
  asBotMxid: AS_BOT,
  historyVisibility: "shared",
  joinRules: "invite",
  guestAccess: "forbidden",
  emitPortalState: true,
};

/** In-memory {@link RemoteAdapter} that records sends and can emit inbound messages. */
class FakeAdapter implements RemoteAdapter {
  readonly platform: Platform = PLATFORM;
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
  on(
    event: "message" | "status",
    handler: ((m: InboundMessage) => void) | ((s: AdapterStatus) => void),
  ): void {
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

/** A remote (platform) inbound message from "alice" in conversation "conv1". */
function remoteMessage(remoteMessageId: string, text: string): InboundMessage {
  return {
    platform: PLATFORM,
    remoteConversationId: "conv1",
    conversationName: "Alice",
    isGroup: false,
    remoteSenderId: "alice",
    senderName: "Alice",
    remoteMessageId,
    timestamp: 0,
    text,
  };
}

function sendEvents(client: FakeMatrixClient): Call[] {
  return client.calls().filter((c: Call) => c.kind === "sendEvent");
}

let dir: string;
let dbPath: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "m8-reconnect-"));
  dbPath = join(dir, "bridge.sqlite3");
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** Compose a runtime over the durable store at `dbPath` (a fresh open each call). */
function boot(store: SqliteMappingStore): {
  client: FakeMatrixClient;
  adapter: FakeAdapter;
  runtime: BridgeRuntime;
} {
  const client = new FakeMatrixClient().withRoomId(ROOM);
  const adapter = new FakeAdapter();
  const runtime = createBridgeRuntime({
    adapter,
    client,
    store,
    receiver: { hsToken: HS_TOKEN, platform: PLATFORM, homeserver: HOMESERVER },
    portalConfig: PORTAL_CONFIG,
    now: () => 0,
    rng: () => 0.5,
  });
  return { client, adapter, runtime };
}

describe("reconnect integrity (durable store survives a restart)", () => {
  it("drops the replayed backlog (exactly-once) and never duplicates the portal", async () => {
    // --- pre-disconnect -------------------------------------------------------
    const store1 = new SqliteMappingStore(dbPath);
    const first = boot(store1);
    first.adapter.emit(remoteMessage("m1", "one"));
    first.adapter.emit(remoteMessage("m2", "two"));
    await first.runtime.tick();

    expect(sendEvents(first.client)).toHaveLength(2);
    expect(store1.portalCount()).toBe(1);
    expect(store1.getPortalByRemote(PLATFORM, "conv1")?.matrixRoomId).toBe(ROOM);

    // --- simulated restart: stop, close, reopen the SAME database -------------
    await first.runtime.stop();
    store1.close();

    const store2 = new SqliteMappingStore(dbPath);
    const second = boot(store2);

    // The portal + dedup marks survived the reopen.
    expect(store2.portalCount()).toBe(1);
    expect(store2.getPortalByRemote(PLATFORM, "conv1")?.matrixRoomId).toBe(ROOM);

    // --- reconnect: replay the gap (m1, m2) + one genuinely new message -------
    second.adapter.emit(remoteMessage("m1", "one"));
    second.adapter.emit(remoteMessage("m2", "two"));
    second.adapter.emit(remoteMessage("m3", "three"));
    await second.runtime.tick();

    // DEDUP-1 dropped the two replays; only the new message was relayed.
    const sent = sendEvents(second.client);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      roomId: ROOM,
      eventType: "m.room.message",
      content: { msgtype: "m.text", body: "three" },
    });

    // No portal duplication across the reconnect.
    expect(store2.portalCount()).toBe(1);

    await second.runtime.stop();
    store2.close();
  });

  it("preserves the durable outbox FIFO drain order across the restart", async () => {
    // --- pre-disconnect: enqueue outbound work into the durable FIFO ----------
    const store1 = new SqliteMappingStore(dbPath);
    store1.upsertPortal({
      platform: PLATFORM,
      remoteConversationId: "conv1",
      matrixRoomId: ROOM,
      createdAt: 0,
    });
    store1.outboxEnqueue({
      platform: PLATFORM,
      remoteConversationId: "conv1",
      payloadJson: '{"seq":1}',
      createdAt: 10,
      nextAttemptAt: 0,
    });
    store1.outboxEnqueue({
      platform: PLATFORM,
      remoteConversationId: "conv1",
      payloadJson: '{"seq":2}',
      createdAt: 20,
      nextAttemptAt: 0,
    });
    store1.outboxEnqueue({
      platform: PLATFORM,
      remoteConversationId: "conv1",
      payloadJson: '{"seq":3}',
      createdAt: 30,
      nextAttemptAt: 0,
    });
    store1.close();

    // --- reopen: the queued rows survive in enqueue (FIFO) order --------------
    const store2 = new SqliteMappingStore(dbPath);
    const due = store2.outboxDue(1000, 100);
    expect(due.map((r) => r.payloadJson)).toEqual(['{"seq":1}', '{"seq":2}', '{"seq":3}']);
    expect(store2.portalCount()).toBe(1);
    store2.close();
  });
});
