/**
 * M8 Batch C — duplicate/echo suppression under load (design.md M8, H.4 dedup,
 * G.2 loop/echo guard, I.6 metrics, Part L offline verifier).
 *
 * Where `reconnect-integrity.test.ts` proves a single clean restart, this suite
 * drives the SAME guarantees under a burst: ~2000 inbound events across a
 * reconnect boundary, replayed appservice transaction batches, and an echo storm
 * of own-sender events. It asserts:
 *
 *   - exactly-once admission (one `sendEvent` per genuinely-new inbound);
 *   - `matrix_china_dedup_dropped_total` counts every DEDUP-1 drop exactly;
 *   - replayed `txnId`s are idempotent (DEDUP-3) and never re-forward;
 *   - own ghosts / AS-bot / `m.notice` are fully loop-guarded (admitted 0);
 *   - DEDUP-5 prune is bounded and re-admits once the TTL lapses;
 *   - the txnId LRU stays bounded at capacity under a burst (no unbounded growth).
 *
 * Everything side-effecting is injected, so this runs hermetically in CI.
 */
import { describe, it, expect } from "vitest";
import { createBridgeRuntime, type BridgeRuntime } from "../src/matrix/runtime.js";
import { FakeMatrixClient, type Call } from "../src/matrix/client.js";
import { TxnDeduper } from "../src/matrix/appservice.js";
import { MemoryMappingStore } from "../src/memory-store.js";
import { createBridgeRegistry, type MetricsRegistry } from "../src/metrics.js";
import { DEFAULT_PORTAL_CONFIG, type PortalConfig } from "../src/provisioning.js";
import type { MatrixEvent } from "../src/matrix/appservice.js";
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
const OPERATOR = "@operator:localhost";
const GHOST_ALICE = "@wc_alice:localhost";
const DAY_MS = 24 * 60 * 60 * 1000;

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

function matrixMessage(eventId: string, sender: string, text: string, msgtype = "m.text"): MatrixEvent {
  return { eventId, type: "m.room.message", roomId: ROOM, sender, content: { msgtype, body: text } };
}

function sendEvents(client: FakeMatrixClient): Call[] {
  return client.calls().filter((c: Call) => c.kind === "sendEvent");
}

function makeRuntime(reg: MetricsRegistry): {
  store: MemoryMappingStore;
  client: FakeMatrixClient;
  adapter: FakeAdapter;
  runtime: BridgeRuntime;
} {
  const store = new MemoryMappingStore();
  const client = new FakeMatrixClient().withRoomId(ROOM);
  const adapter = new FakeAdapter();
  const runtime = createBridgeRuntime({
    adapter,
    client,
    store,
    receiver: { hsToken: HS_TOKEN, platform: PLATFORM, homeserver: HOMESERVER },
    portalConfig: PORTAL_CONFIG,
    metrics: reg,
    now: () => 0,
    rng: () => 0.5,
  });
  return { store, client, adapter, runtime };
}

describe("load dedup — inbound burst across a reconnect boundary", () => {
  it("relays ~2000 inbound events exactly once and counts every DEDUP-1 drop", async () => {
    const reg = createBridgeRegistry();
    const { store, client, adapter, runtime } = makeRuntime(reg);

    const UNIQUE = 1000;
    const ids = Array.from({ length: UNIQUE }, (_, i) => `m${i}`);

    // Pre-disconnect: 1000 unique messages, each relayed once.
    for (const id of ids) adapter.emit(remoteMessage(id, `body-${id}`));
    await runtime.tick();
    expect(sendEvents(client)).toHaveLength(UNIQUE);
    expect(store.portalCount()).toBe(1);

    // Reconnect: the adapter replays the whole 1000-message gap, interleaved with
    // 5 genuinely new messages. Total inbound this phase = 1005.
    const NEW = 5;
    for (let i = 0; i < UNIQUE; i++) {
      adapter.emit(remoteMessage(ids[i], `body-${ids[i]}`)); // replay → drop
      if (i < NEW) adapter.emit(remoteMessage(`n${i}`, `new-${i}`)); // new → relay
    }
    await runtime.tick();

    // Exactly-once: only the 5 new messages added a sendEvent.
    expect(sendEvents(client)).toHaveLength(UNIQUE + NEW);
    // No portal duplication under the burst.
    expect(store.portalCount()).toBe(1);

    // I.6: every one of the 1000 replays was counted as a dedup drop, and the
    // messages_in counter reflects exactly the 1005 admitted inbound messages.
    expect(reg.get("matrix_china_dedup_dropped_total", { platform: PLATFORM })).toBe(UNIQUE);
    expect(reg.get("matrix_china_messages_total", { platform: PLATFORM, direction: "in" })).toBe(
      UNIQUE + NEW,
    );

    await runtime.stop();
  });

  it("DEDUP-5: prune is bounded and re-admits an id once the TTL lapses", async () => {
    const reg = createBridgeRegistry();
    const { adapter, runtime } = makeRuntime(reg);

    adapter.emit(remoteMessage("m1", "one"));
    await runtime.tick();
    // Within TTL the replay is still dropped.
    expect(runtime.dedup.isInboundDuplicate(PLATFORM, "m1", 0)).toBe(true);

    // Prune at TTL+1 reaps the expired mark (bounded memory: the dedup layer does
    // not grow without limit), so the id becomes admissible again.
    const pruned = runtime.dedup.prune(DAY_MS + 1);
    expect(pruned).toBe(1);
    expect(runtime.dedup.isInboundDuplicate(PLATFORM, "m1", DAY_MS + 1)).toBe(false);

    await runtime.stop();
  });
});

describe("load dedup — replayed transactions + echo storm (outbound)", () => {
  it("DEDUP-3: a replayed txnId batch is idempotent and never re-forwards", async () => {
    const reg = createBridgeRegistry();
    const { store, adapter, runtime } = makeRuntime(reg);
    store.upsertPortal({
      platform: PLATFORM,
      remoteConversationId: "conv1",
      matrixRoomId: ROOM,
      createdAt: 0,
    });

    const batch = {
      events: [
        matrixMessage("$e1", OPERATOR, "one"),
        matrixMessage("$e2", OPERATOR, "two"),
      ],
    };
    const first = runtime.runner.process("txn-burst", HS_TOKEN, batch);
    expect(first).toMatchObject({ admitted: 2, skipped: 0 });

    // Synapse replays the SAME txnId (at-least-once delivery) → rejected, no re-forward.
    const replay = runtime.runner.process("txn-burst", HS_TOKEN, batch);
    expect(replay).toMatchObject({ admitted: 0, skipped: 0, rejected: "duplicate_txn" });

    await runtime.tick();
    expect(adapter.sent.map((m) => m.text)).toEqual(["one", "two"]);

    await runtime.stop();
  });

  it("an echo storm of own-sender events is fully loop-guarded (admitted 0)", async () => {
    const reg = createBridgeRegistry();
    const { store, adapter, runtime } = makeRuntime(reg);
    store.upsertPortal({
      platform: PLATFORM,
      remoteConversationId: "conv1",
      matrixRoomId: ROOM,
      createdAt: 0,
    });

    // A burst of our own ghosts / AS-bot / m.notice feedback echoing back.
    const events: MatrixEvent[] = [];
    for (let i = 0; i < 500; i++) {
      events.push(matrixMessage(`$g${i}`, GHOST_ALICE, `ghost echo ${i}`));
      events.push(matrixMessage(`$b${i}`, AS_BOT, `bot echo ${i}`));
      events.push(matrixMessage(`$n${i}`, AS_BOT, `notice ${i}`, "m.notice"));
    }
    const report = runtime.runner.process("txn-echo", HS_TOKEN, { events });
    expect(report).toMatchObject({ admitted: 0, skipped: 1500 });

    await runtime.tick();
    expect(adapter.sent).toHaveLength(0);

    await runtime.stop();
  });

  it("DEDUP-3: the txnId LRU stays bounded at capacity under a burst", () => {
    const cap = 128;
    const dedup = new TxnDeduper(cap);
    // Feed far more txnIds than the cap; retention must not grow without bound.
    for (let i = 0; i < 2000; i++) {
      expect(dedup.isDuplicateAndMark(`txn-${i}`)).toBe(false);
    }
    expect(dedup.len()).toBeLessThanOrEqual(cap);
    // The oldest entries evicted (a restart-style replay of one is re-accepted)…
    expect(dedup.isDuplicateAndMark("txn-0")).toBe(false);
    // …while a recent one is still remembered as a duplicate.
    expect(dedup.isDuplicateAndMark("txn-1999")).toBe(true);
    expect(dedup.len()).toBeLessThanOrEqual(cap);
  });
});
