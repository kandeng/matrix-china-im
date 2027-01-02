/**
 * M7 Batch D — the simulated end-to-end mirror harness (design.md Part M
 * "End-to-end mirror", Part L offline verifier).
 *
 * This composes a real {@link BridgeRuntime} from a **FakeAdapter ⇄
 * FakeMatrixClient** pair (a fake appservice, no Synapse, no network) and drives
 * the full bridge in BOTH directions deterministically:
 *
 *   Inbound  (remote → Matrix): a remote message provisions an E.2 portal
 *     (history_visibility=shared, join_rules=invite, the DSH-Movie bot +
 *     operators auto-invited with power levels), provisions the ghost, and emits
 *     the timeline event. A DSH-Movie bot that has since LEFT is re-invited on
 *     the next inbound for the existing portal (G.1 step 4a).
 *   Outbound (Matrix → remote): the DSH-Movie bot and a human operator posting
 *     into the portal are forwarded to the platform; the bridge's own ghosts /
 *     AS-bot (including its own `m.notice` feedback) are loop-guarded and never
 *     forwarded back.
 *
 * Everything side-effecting is injected (client, store, adapter, clock, RNG), so
 * this runs hermetically in CI with no live homeserver.
 */
import { describe, it, expect } from "vitest";
import { createBridgeRuntime, type BridgeRuntime } from "../src/matrix/runtime.js";
import { FakeMatrixClient, type Call, type MemberState } from "../src/matrix/client.js";
import type { MatrixEvent } from "../src/matrix/appservice.js";
import { MemoryMappingStore } from "../src/memory-store.js";
import { DEFAULT_PORTAL_CONFIG, type CreateRoomRequest, type PortalConfig } from "../src/provisioning.js";
import { DEFAULT_REINVITE_CONFIG, type ReinviteConfig } from "../src/membership.js";
import type {
  AdapterCapabilities,
  AdapterStatus,
  InboundMessage,
  OutboundMessage,
  Platform,
  RemoteAdapter,
  SendResult,
} from "../src/types.js";

/// ---------------------------------------------------------------------------
/// Fixtures: one WeCom bridge, one DSH-Movie service bot, one human operator.
/// ---------------------------------------------------------------------------

const PLATFORM: Platform = "wecom";
const HOMESERVER = "localhost";
const HS_TOKEN = "hs-secret";
const ROOM = "!portal:localhost";

/** The bridge's own AS-bot (E.2 room creator, PL 100). */
const AS_BOT = "@matrix-china-wecom:localhost";
/** The DSH-Movie service bot (uncapped step-4a re-invite). */
const DSH_BOT = "@dsh-movie-bot:localhost";
/** A human operator (capped step-4a re-invite). */
const OPERATOR = "@operator:localhost";
/** The ghost MXID for remote sender "alice" (`wc_` = the WeCom namespace). */
const GHOST_ALICE = "@wc_alice:localhost";

const CAPS: AdapterCapabilities = {
  group: true,
  media: true,
  replies: true,
  cards: false,
  maxMediaBytes: 25 * 1024 * 1024,
  transport: "websocket",
};

/** The E.2 portal config: DSH-Movie bot + operator auto-invited at PL 50. */
const PORTAL_CONFIG: PortalConfig = {
  ...DEFAULT_PORTAL_CONFIG,
  homeserver: HOMESERVER,
  bridgeVersion: "0.0.0",
  asBotMxid: AS_BOT,
  autoInviteUsers: { [DSH_BOT]: 50, [OPERATOR]: 50 },
  historyVisibility: "shared",
  joinRules: "invite",
  guestAccess: "forbidden",
  emitPortalState: true,
};

/** The G.1 step-4a policy: the DSH-Movie bot is the uncapped service account. */
const REINVITE_CONFIG: ReinviteConfig = {
  ...DEFAULT_REINVITE_CONFIG,
  serviceAccounts: [DSH_BOT],
};

/// ---------------------------------------------------------------------------
/// FakeAdapter — the remote (platform) side of the mirror.
/// ---------------------------------------------------------------------------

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
  /** Simulate the platform delivering an inbound message to the bridge. */
  emit(m: InboundMessage): void {
    for (const h of this.messageHandlers) h(m);
  }
}

/// ---------------------------------------------------------------------------
/// Harness.
/// ---------------------------------------------------------------------------

function makeRuntime(): {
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
    reinvite: REINVITE_CONFIG,
    now: () => 0,
    rng: () => 0.5,
  });
  return { store, client, adapter, runtime };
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

/** A Matrix `m.room.message` posted into the portal by `sender`. */
function matrixMessage(eventId: string, sender: string, text: string, msgtype = "m.text"): MatrixEvent {
  return {
    eventId,
    type: "m.room.message",
    roomId: ROOM,
    sender,
    content: { msgtype, body: text },
  };
}

/** Narrow the recorded `createRoom` call and return its request. */
function createRoomRequest(client: FakeMatrixClient): CreateRoomRequest {
  const call = client.calls().find((c: Call) => c.kind === "createRoom");
  if (!call || call.kind !== "createRoom") throw new Error("expected a createRoom call");
  return call.req;
}

/// ---------------------------------------------------------------------------
/// Inbound: remote → Matrix.
/// ---------------------------------------------------------------------------

describe("e2e mirror (offline) — inbound (remote → Matrix)", () => {
  it("provisions an E.2 portal (auto-invites DSH-Movie bot + operators), the ghost, and emits the message", async () => {
    const { store, client, adapter, runtime } = makeRuntime();

    adapter.emit(remoteMessage("m1", "hello from wecom"));
    await runtime.tick();

    // The portal bijection is committed to the fake room id.
    expect(store.getPortalByRemote(PLATFORM, "conv1")?.matrixRoomId).toBe(ROOM);

    // E.2 create-room: DSH-Movie bot + operator invited, at their power levels.
    const req = createRoomRequest(client);
    expect(req.invite).toEqual([DSH_BOT, OPERATOR]);
    expect(req.power_level_content_override.users).toMatchObject({
      [AS_BOT]: 100,
      [DSH_BOT]: 50,
      [OPERATOR]: 50,
    });

    // E.2 fixed room state: shared history, invite-only, no guest access.
    const historyVisibility = req.initial_state.find((e) => e.type === "m.room.history_visibility");
    const joinRules = req.initial_state.find((e) => e.type === "m.room.join_rules");
    const guestAccess = req.initial_state.find((e) => e.type === "m.room.guest_access");
    expect(historyVisibility?.content).toEqual({ history_visibility: "shared" });
    expect(joinRules?.content).toEqual({ join_rule: "invite" });
    expect(guestAccess?.content).toEqual({ guest_access: "forbidden" });

    // The AMSS portal-state hint is emitted (PORTAL-STATE-1).
    const portalState = req.initial_state.find((e) => e.type === "im.matrix_china.portal");
    expect(portalState).toBeDefined();

    // The ghost is provisioned (registered + display-named + invited).
    const calls = client.calls();
    expect(calls.some((c) => c.kind === "registerUser")).toBe(true);
    expect(calls.some((c) => c.kind === "setDisplayName")).toBe(true);
    expect(calls).toContainEqual({ kind: "invite", roomId: ROOM, userId: GHOST_ALICE });

    // The message is emitted into the portal as the ghost.
    const send = calls.find((c) => c.kind === "sendEvent");
    expect(send).toMatchObject({
      roomId: ROOM,
      sender: GHOST_ALICE,
      eventType: "m.room.message",
      content: { msgtype: "m.text", body: "hello from wecom" },
    });
  });

  it("step-4a: re-invites a DSH-Movie bot that LEFT on the next inbound (existing portal)", async () => {
    const { client, adapter, runtime } = makeRuntime();
    // The portal already exists; the operator is present but the bot has left.
    client.withMembers(ROOM, [
      { userId: AS_BOT, membership: "join" },
      { userId: OPERATOR, membership: "join" },
      { userId: DSH_BOT, membership: "leave" },
    ] as MemberState[]);

    // First inbound creates the portal (step-4a is skipped on create).
    adapter.emit(remoteMessage("m1", "one"));
    await runtime.tick();
    // Second inbound finds the existing portal → reconcile membership.
    adapter.emit(remoteMessage("m2", "two"));
    await runtime.tick();

    const invited = client
      .calls()
      .filter((c): c is Extract<Call, { kind: "invite" }> => c.kind === "invite")
      .map((c) => c.userId);

    // The absent DSH-Movie bot (a service account) is re-invited, uncapped…
    expect(invited).toContain(DSH_BOT);
    // …while the joined operator is NOT re-invited.
    expect(invited).not.toContain(OPERATOR);
  });

  it("step-4a: never re-invites a BANNED DSH-Movie bot and latches one alert", async () => {
    const { client, adapter, runtime } = makeRuntime();
    client.withMembers(ROOM, [
      { userId: OPERATOR, membership: "join" },
      { userId: DSH_BOT, membership: "ban" },
    ] as MemberState[]);

    adapter.emit(remoteMessage("m1", "one"));
    await runtime.tick();
    adapter.emit(remoteMessage("m2", "two"));
    await runtime.tick();
    // A third inbound must not re-raise the (latched) alert.
    adapter.emit(remoteMessage("m3", "three"));
    await runtime.tick();

    const invited = client
      .calls()
      .filter((c): c is Extract<Call, { kind: "invite" }> => c.kind === "invite")
      .map((c) => c.userId);
    expect(invited).not.toContain(DSH_BOT);

    const alerts = runtime.membershipAlerts();
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ kind: "member_banned", roomId: ROOM, userId: DSH_BOT });
  });
});

/// ---------------------------------------------------------------------------
/// Outbound: Matrix → remote.
/// ---------------------------------------------------------------------------

describe("e2e mirror (offline) — outbound (Matrix → remote)", () => {
  it("forwards DSH-Movie bot + human operator messages to the platform", async () => {
    const { store, adapter, runtime } = makeRuntime();
    store.upsertPortal({
      platform: PLATFORM,
      remoteConversationId: "conv1",
      matrixRoomId: ROOM,
      createdAt: 0,
    });

    const report = runtime.runner.process("txn-fwd", HS_TOKEN, {
      events: [
        matrixMessage("$dsh", DSH_BOT, "command from dsh-movie"),
        matrixMessage("$op", OPERATOR, "reply from operator"),
      ],
    });
    expect(report).toMatchObject({ admitted: 2, skipped: 0 });

    await runtime.tick();
    expect(adapter.sent).toHaveLength(2);
    expect(adapter.sent.map((m) => m.text)).toEqual([
      "command from dsh-movie",
      "reply from operator",
    ]);
    expect(adapter.sent[0]).toMatchObject({
      platform: PLATFORM,
      remoteConversationId: "conv1",
    });
  });

  it("loop-guard: own ghost + AS-bot events (incl. the bridge's own m.notice) are never forwarded", async () => {
    const { store, adapter, runtime } = makeRuntime();
    store.upsertPortal({
      platform: PLATFORM,
      remoteConversationId: "conv1",
      matrixRoomId: ROOM,
      createdAt: 0,
    });

    const report = runtime.runner.process("txn-guard", HS_TOKEN, {
      events: [
        // Our own ghost echoing an inbound message back.
        matrixMessage("$ghost", GHOST_ALICE, "ghost echo"),
        // The AS bot itself.
        matrixMessage("$bot", AS_BOT, "bot echo"),
        // The bridge's own m.notice feedback (media-failure / control-room) — not
        // actionable, and loop-guarded because it is sent by an own sender.
        matrixMessage("$notice", AS_BOT, "bridge notice", "m.notice"),
      ],
    });
    expect(report).toMatchObject({ admitted: 0, skipped: 3 });

    await runtime.tick();
    expect(adapter.sent).toHaveLength(0);
  });
});

/// ---------------------------------------------------------------------------
/// Full round trip on one portal.
/// ---------------------------------------------------------------------------

describe("e2e mirror (offline) — full round trip", () => {
  it("mirrors a remote message into Matrix and an operator reply back to the platform", async () => {
    const { store, client, adapter, runtime } = makeRuntime();

    // Remote → Matrix.
    adapter.emit(remoteMessage("m1", "inbound hi"));
    await runtime.tick();
    expect(store.getPortalByRemote(PLATFORM, "conv1")?.matrixRoomId).toBe(ROOM);
    expect(client.calls().some((c) => c.kind === "sendEvent")).toBe(true);

    // Matrix → remote, into the SAME portal the inbound just created.
    const report = runtime.runner.process("txn-round", HS_TOKEN, {
      events: [matrixMessage("$op", OPERATOR, "outbound reply")],
    });
    expect(report).toMatchObject({ admitted: 1, skipped: 0 });
    await runtime.tick();

    expect(adapter.sent).toHaveLength(1);
    expect(adapter.sent[0]).toMatchObject({
      platform: PLATFORM,
      remoteConversationId: "conv1",
      text: "outbound reply",
    });
  });
});
