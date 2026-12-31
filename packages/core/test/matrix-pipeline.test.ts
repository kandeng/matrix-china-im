import { describe, it, expect } from "vitest";
import {
  InboundPipeline,
  MatrixToRemoteHandler,
  createAdapterSender,
} from "../src/matrix/pipeline.js";
import { FakeMatrixClient } from "../src/matrix/client.js";
import { OutboundDispatcher } from "../src/matrix/outbound.js";
import { MembershipReconciler } from "../src/membership.js";
import type { MatrixEvent } from "../src/matrix/appservice.js";
import { Deduper } from "../src/dedup.js";
import { MemoryMappingStore } from "../src/memory-store.js";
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
import type { PortalRow } from "../src/store.js";

const CAPS: AdapterCapabilities = {
  group: true,
  media: true,
  replies: true,
  cards: false,
  maxMediaBytes: 25 * 1024 * 1024,
  transport: "websocket",
};

/** A minimal in-memory RemoteAdapter that records sends and can emit inbound. */
class FakeAdapter implements RemoteAdapter {
  readonly platform: Platform = "wecom";
  readonly capabilities: AdapterCapabilities = CAPS;
  readonly sent: OutboundMessage[] = [];
  result: SendResult = { ok: true, retriable: false, remoteMessageId: "r1" };
  private messageHandlers: Array<(m: InboundMessage) => void> = [];

  async start(): Promise<void> {}
  async stop(): Promise<void> {}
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
    return { connected: true, accounts: 1 };
  }
  emit(m: InboundMessage): void {
    for (const h of this.messageHandlers) h(m);
  }
}

const PORTAL_CFG: PortalConfig = {
  ...DEFAULT_PORTAL_CONFIG,
  homeserver: "localhost",
  asBotMxid: "@matrix-china-wecom:localhost",
};

function inbound(over: Partial<InboundMessage> = {}): InboundMessage {
  return {
    platform: "wecom",
    remoteConversationId: "conv1",
    conversationName: "Alice",
    isGroup: false,
    remoteSenderId: "alice",
    senderName: "Alice",
    remoteMessageId: "m1",
    timestamp: 1000,
    text: "hello",
    ...over,
  };
}

function makePipeline() {
  const store = new MemoryMappingStore();
  const client = new FakeMatrixClient().withRoomId("!p:localhost");
  const dedup = new Deduper(store);
  const pipeline = new InboundPipeline({
    client,
    store,
    dedup,
    portalConfig: PORTAL_CFG,
    now: () => 1000,
  });
  return { store, client, dedup, pipeline };
}

describe("InboundPipeline (remote -> Matrix)", () => {
  it("creates a portal, provisions a ghost, and emits the text as that ghost", async () => {
    const { store, client, pipeline } = makePipeline();
    await pipeline.handle(inbound());

    const kinds = client.calls().map((c) => c.kind);
    expect(kinds).toEqual([
      "createRoom",
      "registerUser",
      "setDisplayName",
      "invite",
      "sendEvent",
    ]);

    const send = client.calls().find((c) => c.kind === "sendEvent");
    expect(send).toMatchObject({
      roomId: "!p:localhost",
      sender: "@wc_alice:localhost",
      eventType: "m.room.message",
      content: { msgtype: "m.text", body: "hello" },
    });

    expect(store.getPortalByRemote("wecom", "conv1")?.matrixRoomId).toBe("!p:localhost");
    expect(store.getGhost("wecom", "alice")?.matrixUserId).toBe("@wc_alice:localhost");
    // The event mapping is recorded for QUOTE-1 reply resolution.
    expect(store.getMatrixEventId("wecom", "m1")).toBe("$evt1");
  });

  it("reuses an existing portal/ghost on a second conversation message", async () => {
    const { client, pipeline } = makePipeline();
    await pipeline.handle(inbound({ remoteMessageId: "m1" }));
    await pipeline.handle(inbound({ remoteMessageId: "m2", text: "again" }));
    const kinds = client.calls().map((c) => c.kind);
    // Only ONE createRoom / registerUser across both messages.
    expect(kinds.filter((k) => k === "createRoom")).toHaveLength(1);
    expect(kinds.filter((k) => k === "registerUser")).toHaveLength(1);
    expect(kinds.filter((k) => k === "sendEvent")).toHaveLength(2);
  });

  it("DEDUP-1: a replayed remoteMessageId is a no-op", async () => {
    const { client, pipeline } = makePipeline();
    await pipeline.handle(inbound({ remoteMessageId: "dup" }));
    const before = client.calls().length;
    await pipeline.handle(inbound({ remoteMessageId: "dup" }));
    expect(client.calls().length).toBe(before);
  });

  it("uploads and emits a sniffed image attachment", async () => {
    const { client, pipeline } = makePipeline();
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    await pipeline.handle(
      inbound({ text: undefined, media: [{ mimeType: "image/png", filename: "pic.png", data: png }] }),
    );
    const upload = client.calls().find((c) => c.kind === "uploadMedia");
    expect(upload).toMatchObject({ sender: "@wc_alice:localhost", mimetype: "image/png" });
    const send = client.calls().find((c) => c.kind === "sendEvent");
    expect(send?.kind === "sendEvent" && (send.content as { msgtype: string }).msgtype).toBe("m.image");
  });

  it("F.3: an unsupported media type emits a clean m.notice rejection", async () => {
    const { client, pipeline } = makePipeline();
    const junk = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    await pipeline.handle(
      inbound({ text: undefined, media: [{ mimeType: "application/x-junk", filename: "a.bin", data: junk }] }),
    );
    const send = client.calls().find((c) => c.kind === "sendEvent");
    expect(send?.kind === "sendEvent" && (send.content as { msgtype: string }).msgtype).toBe("m.notice");
    expect(
      send?.kind === "sendEvent" &&
        (send.content as Record<string, unknown>)["im.matrix_china.media_error"],
    ).toMatchObject({ code: "unsupported_codec" });
    // No upload happened for a rejected attachment.
    expect(client.calls().some((c) => c.kind === "uploadMedia")).toBe(false);
  });
});

describe("MatrixToRemoteHandler (Matrix -> remote)", () => {
  function portalRow(): PortalRow {
    return { platform: "wecom", remoteConversationId: "conv1", matrixRoomId: "!p:localhost", createdAt: 0 };
  }

  function setup() {
    const store = new MemoryMappingStore();
    store.upsertPortal(portalRow());
    const client = new FakeMatrixClient();
    const adapter = new FakeAdapter();
    const dispatcher = new OutboundDispatcher(store, createAdapterSender(adapter), undefined, () => 0, () => 0.5);
    const handler = new MatrixToRemoteHandler({ client, store, dispatcher });
    return { store, client, adapter, dispatcher, handler };
  }

  it("maps a text message, resolving the sender display name (G.4)", async () => {
    const { client, adapter, dispatcher, handler } = setup();
    client.withMemberName("!p:localhost", "@alice:localhost", "Alice W");
    const event: MatrixEvent = {
      eventId: "$x1",
      type: "m.room.message",
      roomId: "!p:localhost",
      sender: "@alice:localhost",
      content: { msgtype: "m.text", body: "hi there" },
    };
    handler.handle(portalRow(), event);
    await handler.settle();
    await dispatcher.drain();

    expect(adapter.sent).toHaveLength(1);
    expect(adapter.sent[0]).toMatchObject({
      platform: "wecom",
      remoteConversationId: "conv1",
      senderDisplayName: "Alice W",
      text: "hi there",
    });
  });

  it("falls back to the MXID localpart when no display name is set", async () => {
    const { adapter, dispatcher, handler } = setup();
    handler.handle(portalRow(), {
      eventId: "$x2",
      type: "m.room.message",
      roomId: "!p:localhost",
      sender: "@bob:localhost",
      content: { msgtype: "m.text", body: "yo" },
    });
    await handler.settle();
    await dispatcher.drain();
    expect(adapter.sent[0]?.senderDisplayName).toBe("bob");
  });

  it("downloads MXC media and sniffs the mimetype", async () => {
    const { client, adapter, dispatcher, handler } = setup();
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    client.withMedia("mxc://localhost/img1", png);
    handler.handle(portalRow(), {
      eventId: "$x3",
      type: "m.room.message",
      roomId: "!p:localhost",
      sender: "@alice:localhost",
      content: { msgtype: "m.image", body: "pic.png", url: "mxc://localhost/img1" },
    });
    await handler.settle();
    await dispatcher.drain();
    const out = adapter.sent[0];
    expect(out?.media).toHaveLength(1);
    expect(out?.media?.[0]).toMatchObject({ mimeType: "image/png", filename: "pic.png" });
    // The binary media must survive the outbox's JSON round-trip intact (regression:
    // JSON.stringify(Uint8Array) corrupts the bytes; the wire codec base64-encodes them).
    expect(Array.from(out?.media?.[0]?.data ?? [])).toEqual(Array.from(png));
  });

  it("QUOTE-3: reverse-maps m.relates_to to the remote message id", async () => {
    const { store, adapter, dispatcher, handler } = setup();
    store.putEventMapping({
      platform: "wecom",
      remoteMessageId: "remote-9",
      matrixEventId: "$orig",
      direction: "in",
      createdAt: 0,
    });
    handler.handle(portalRow(), {
      eventId: "$x4",
      type: "m.room.message",
      roomId: "!p:localhost",
      sender: "@alice:localhost",
      content: {
        msgtype: "m.text",
        body: "reply",
        "m.relates_to": { "m.in_reply_to": { event_id: "$orig" } },
      },
    });
    await handler.settle();
    await dispatcher.drain();
    expect(adapter.sent[0]?.replyToRemoteMessageId).toBe("remote-9");
  });

  it("ignores a non-message event (nothing enqueued)", async () => {
    const { adapter, dispatcher, handler } = setup();
    handler.handle(portalRow(), {
      eventId: "$x5",
      type: "m.room.member",
      roomId: "!p:localhost",
      sender: "@alice:localhost",
      stateKey: "@alice:localhost",
      content: { membership: "join" },
    });
    await handler.settle();
    await dispatcher.drain();
    expect(adapter.sent).toHaveLength(0);
  });
});

describe("InboundPipeline G.1 step-4a membership reconciliation (M7)", () => {
  const BOT = "@dsh-movie-bot:localhost";

  /** A pipeline whose portal desires the DSH-Movie bot, with a live reconciler. */
  function makeReconcilePipeline() {
    const store = new MemoryMappingStore();
    const client = new FakeMatrixClient().withRoomId("!p:localhost");
    const dedup = new Deduper(store);
    const portalConfig: PortalConfig = {
      ...PORTAL_CFG,
      autoInviteUsers: { [BOT]: 50 },
    };
    const reconciler = new MembershipReconciler(
      { enabled: true, maxAttempts: 3, cooldownMs: 0, serviceAccounts: [BOT] },
      () => 1000,
    );
    const pipeline = new InboundPipeline({
      client,
      store,
      dedup,
      portalConfig,
      reconciler,
      now: () => 1000,
    });
    return { store, client, pipeline };
  }

  it("does NOT reconcile on the creating inbound (E.2 already invited the roster)", async () => {
    const { client, pipeline } = makeReconcilePipeline();
    await pipeline.handle(inbound({ remoteMessageId: "m1" }));
    // No getMembers on the create path.
    expect(client.calls().some((c) => c.kind === "getMembers")).toBe(false);
  });

  it("re-invites the missing DSH-Movie bot on a later inbound for the same portal", async () => {
    const { client, pipeline } = makeReconcilePipeline();
    await pipeline.handle(inbound({ remoteMessageId: "m1" }));
    // The bot left / never joined: seed an empty member list for the portal.
    client.withMembers("!p:localhost", []);
    await pipeline.handle(inbound({ remoteMessageId: "m2", text: "again" }));

    expect(client.calls().some((c) => c.kind === "getMembers")).toBe(true);
    const botInvite = client
      .calls()
      .find((c) => c.kind === "invite" && c.userId === BOT);
    expect(botInvite).toBeDefined();
  });

  it("does not re-invite a bot that is already joined", async () => {
    const { client, pipeline } = makeReconcilePipeline();
    await pipeline.handle(inbound({ remoteMessageId: "m1" }));
    client.withMembers("!p:localhost", [{ userId: BOT, membership: "join" }]);
    await pipeline.handle(inbound({ remoteMessageId: "m2", text: "again" }));

    expect(client.calls().some((c) => c.kind === "getMembers")).toBe(true);
    expect(
      client.calls().some((c) => c.kind === "invite" && c.userId === BOT),
    ).toBe(false);
  });

  it("is a no-op when the roster is empty (existing portals keep their old behavior)", async () => {
    const store = new MemoryMappingStore();
    const client = new FakeMatrixClient().withRoomId("!p:localhost");
    const pipeline = new InboundPipeline({
      client,
      store,
      dedup: new Deduper(store),
      portalConfig: PORTAL_CFG, // autoInviteUsers: {}
      reconciler: new MembershipReconciler(),
      now: () => 1000,
    });
    await pipeline.handle(inbound({ remoteMessageId: "m1" }));
    await pipeline.handle(inbound({ remoteMessageId: "m2", text: "again" }));
    expect(client.calls().some((c) => c.kind === "getMembers")).toBe(false);
  });
});

describe("createAdapterSender", () => {
  it("marks DEDUP-2 outbound echo on a successful send with a remote id", async () => {
    const store = new MemoryMappingStore();
    const dedup = new Deduper(store);
    const adapter = new FakeAdapter();
    const sender = createAdapterSender(adapter, { dedup, now: () => 5000 });
    const res = await sender({
      platform: "wecom",
      remoteConversationId: "conv1",
      senderDisplayName: "Alice",
      text: "hi",
    } satisfies OutboundMessage);
    expect(res).toMatchObject({ ok: true });
    expect(dedup.isOwnEcho("wecom", "r1", 5000)).toBe(true);
  });

  it("classifies a thrown adapter error as transient/retriable", async () => {
    const adapter = new FakeAdapter();
    adapter.send = async () => {
      throw new Error("network down");
    };
    const sender = createAdapterSender(adapter);
    const res = await sender({
      platform: "wecom",
      remoteConversationId: "conv1",
      senderDisplayName: "Alice",
      text: "hi",
    } satisfies OutboundMessage);
    expect(res).toMatchObject({ ok: false, retriable: true, errorCode: "ADAPTER_THROW" });
  });
});
