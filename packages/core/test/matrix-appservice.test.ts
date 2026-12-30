import { describe, it, expect } from "vitest";
import {
  parseTransaction,
  parseEvent,
  isRoomMessage,
  msgtype,
  body,
  isOwnSender,
  TxnDeduper,
  processTransaction,
  parseRegistrationYaml,
  AppserviceRunner,
  type ReceiverConfig,
  type OutboundHandler,
  type MatrixEvent,
} from "../src/matrix/appservice.js";
import { MemoryMappingStore } from "../src/memory-store.js";
import type { PortalRow } from "../src/store.js";

function cfg(): ReceiverConfig {
  return { hsToken: "hs-secret", platform: "wechat_personal", homeserver: "localhost" };
}

function message(eventId: string, roomId: string, sender: string, extra: Partial<MatrixEvent> = {}): MatrixEvent {
  return {
    eventId,
    type: "m.room.message",
    roomId,
    sender,
    content: { msgtype: "m.text", body: "hi" },
    ...extra,
  };
}

function seededStore(): MemoryMappingStore {
  const store = new MemoryMappingStore();
  const row: PortalRow = {
    platform: "wechat_personal",
    remoteConversationId: "12345@chatroom",
    matrixRoomId: "!bridged:localhost",
    createdAt: 1,
  };
  store.upsertPortal(row);
  return store;
}

class RecordingHandler implements OutboundHandler {
  readonly recorded: Array<{ roomId: string; eventId: string }> = [];
  handle(portal: PortalRow, event: MatrixEvent): void {
    this.recorded.push({ roomId: portal.matrixRoomId, eventId: event.eventId });
  }
}

describe("appservice wire parsing", () => {
  it("parses a room message from snake_case wire form", () => {
    const txn = parseTransaction({
      events: [
        {
          event_id: "$abc",
          type: "m.room.message",
          room_id: "!room:localhost",
          sender: "@alice:localhost",
          content: { msgtype: "m.text", body: "hello" },
          origin_server_ts: 1_700_000_000_000,
        },
      ],
    });
    expect(txn.events).toHaveLength(1);
    const ev = txn.events[0];
    expect(ev.type).toBe("m.room.message");
    expect(msgtype(ev)).toBe("m.text");
    expect(body(ev)).toBe("hello");
    expect(isRoomMessage(ev)).toBe(true);
    expect(ev.originServerTs).toBe(1_700_000_000_000);
    expect(ev.stateKey).toBeUndefined();
  });

  it("empty transaction defaults to no events", () => {
    expect(parseTransaction({}).events).toHaveLength(0);
    expect(parseTransaction(undefined).events).toHaveLength(0);
  });

  it("a state event is not a room message", () => {
    const ev = parseEvent({
      event_id: "$s1",
      type: "m.room.message",
      room_id: "!room:localhost",
      sender: "@alice:localhost",
      state_key: "",
      content: {},
    });
    expect(isRoomMessage(ev)).toBe(false);
    expect(ev.stateKey).toBe("");
  });
});

describe("echo/loop guard (G.2 step 2)", () => {
  it("AS bot + own ghosts are own senders; humans/other bots/other platforms are not", () => {
    const c = cfg();
    expect(isOwnSender("@matrix-china-wechat:localhost", c)).toBe(true);
    expect(isOwnSender("@wx_bob:localhost", c)).toBe(true);
    expect(isOwnSender("@dsh-movie-bot:localhost", c)).toBe(false);
    expect(isOwnSender("@alice:localhost", c)).toBe(false);
    // A different platform's ghost is not this bridge's own sender.
    expect(isOwnSender("@wc_carol:localhost", c)).toBe(false);
    // Malformed mxids are never own senders.
    expect(isOwnSender("not-an-mxid", c)).toBe(false);
    expect(isOwnSender("@:localhost", c)).toBe(false);
  });
});

describe("TxnDeduper LRU (H.4)", () => {
  it("marks first-seen as new, replays as duplicate, evicts past capacity", () => {
    const d = new TxnDeduper(2);
    expect(d.isDuplicateAndMark("a")).toBe(false);
    expect(d.isDuplicateAndMark("a")).toBe(true);
    expect(d.isDuplicateAndMark("b")).toBe(false);
    expect(d.len()).toBe(2);
    // Adding "c" evicts the oldest ("a").
    expect(d.isDuplicateAndMark("c")).toBe(false);
    expect(d.len()).toBe(2);
    expect(d.isDuplicateAndMark("a")).toBe(false); // evicted → seen anew
  });

  it("cap 0 disables retention (nothing is ever a duplicate)", () => {
    const d = new TxnDeduper(0);
    expect(d.isDuplicateAndMark("x")).toBe(false);
    expect(d.isDuplicateAndMark("x")).toBe(false);
    expect(d.len()).toBe(0);
  });
});

describe("processTransaction (pure pipeline)", () => {
  it("rejects a bad token without dispatch", () => {
    const store = seededStore();
    const handler = new RecordingHandler();
    const dedup = new TxnDeduper(16);
    const report = processTransaction(
      cfg(),
      "t1",
      "wrong",
      { events: [message("$1", "!bridged:localhost", "@alice:localhost")] },
      store,
      dedup,
      handler,
    );
    expect(report.rejected).toBe("bad_token");
    expect(handler.recorded).toHaveLength(0);
  });

  it("a duplicate txn is idempotent and not re-dispatched", () => {
    const store = seededStore();
    const handler = new RecordingHandler();
    const dedup = new TxnDeduper(16);
    const txn = { events: [message("$1", "!bridged:localhost", "@alice:localhost")] };
    const first = processTransaction(cfg(), "t1", "hs-secret", txn, store, dedup, handler);
    expect(first.admitted).toBe(1);
    const second = processTransaction(cfg(), "t1", "hs-secret", txn, store, dedup, handler);
    expect(second.rejected).toBe("duplicate_txn");
    expect(handler.recorded).toHaveLength(1);
  });

  it("filters echo, state, and unbridged events", () => {
    const store = seededStore();
    const handler = new RecordingHandler();
    const dedup = new TxnDeduper(16);
    const stateEvent = message("$s", "!bridged:localhost", "@alice:localhost", { stateKey: "" });
    const report = processTransaction(
      cfg(),
      "t1",
      "hs-secret",
      {
        events: [
          message("$ok", "!bridged:localhost", "@alice:localhost"), // admitted
          message("$echo", "!bridged:localhost", "@wx_bob:localhost"), // own ghost
          message("$bot", "!bridged:localhost", "@matrix-china-wechat:localhost"), // AS bot
          message("$dsh", "!bridged:localhost", "@dsh-movie-bot:localhost"), // admitted
          message("$unbridged", "?unbridged:localhost", "@alice:localhost"), // unknown room
          stateEvent, // state, not message
        ],
      },
      store,
      dedup,
      handler,
    );
    expect(report.admitted).toBe(2);
    expect(report.skipped).toBe(4);
    expect(handler.recorded.map((r) => r.eventId)).toEqual(["$ok", "$dsh"]);
  });
});

describe("registration.yaml reader", () => {
  it("reads the flat identity keys and ignores namespaces", () => {
    const yaml = [
      "id: matrix-china-wechat",
      'as_token: "AS"',
      'hs_token: "HS"',
      "url: http://127.0.0.1:9001",
      "sender_localpart: matrix-china-wechat",
      "rate_limited: false",
      "namespaces:",
      "  users:",
      "    - exclusive: true",
      '      regex: "@wx_.*"',
    ].join("\n");
    const reg = parseRegistrationYaml(yaml);
    expect(reg.id).toBe("matrix-china-wechat");
    expect(reg.asToken).toBe("AS");
    expect(reg.hsToken).toBe("HS");
    expect(reg.url).toBe("http://127.0.0.1:9001");
    expect(reg.senderLocalpart).toBe("matrix-china-wechat");
  });
});

describe("AppserviceRunner HTTP surface", () => {
  it("dispatches, idempotently 200s a replay, and 403s a bad token", async () => {
    const store = seededStore();
    const handler = new RecordingHandler();
    const runner = new AppserviceRunner({ cfg: cfg(), store, handler, dedupCap: 16 });
    const port = await runner.start(0);
    const base = `http://127.0.0.1:${port}/_matrix/app/v1/transactions`;
    // The HTTP surface parses snake_case wire JSON (not the camelCase MatrixEvent).
    const bodyText = JSON.stringify({
      events: [
        {
          event_id: "$1",
          type: "m.room.message",
          room_id: "!bridged:localhost",
          sender: "@alice:localhost",
          content: { msgtype: "m.text", body: "hi" },
        },
      ],
    });
    try {
      const ok = await fetch(`${base}/t1?access_token=hs-secret`, { method: "PUT", body: bodyText });
      expect(ok.status).toBe(200);
      expect(handler.recorded).toHaveLength(1);

      // Same txn id replayed → idempotent 200, no re-dispatch.
      const dup = await fetch(`${base}/t1?access_token=hs-secret`, { method: "PUT", body: bodyText });
      expect(dup.status).toBe(200);
      expect(handler.recorded).toHaveLength(1);

      // Wrong token → 403, still no dispatch.
      const bad = await fetch(`${base}/t2?access_token=nope`, { method: "PUT", body: bodyText });
      expect(bad.status).toBe(403);
      expect(handler.recorded).toHaveLength(1);

      // Unknown endpoint → 404.
      const missing = await fetch(`http://127.0.0.1:${port}/_matrix/app/v1/nope`, { method: "PUT", body: "{}" });
      expect(missing.status).toBe(404);
    } finally {
      await runner.stop();
    }
  });

  it("accepts the hs_token via the Authorization: Bearer header (MSC2684)", async () => {
    // Synapse 1.157+ presents the hs_token in the Authorization header with NO
    // `?access_token=` query param; the receiver must accept either source.
    const store = seededStore();
    const handler = new RecordingHandler();
    const runner = new AppserviceRunner({ cfg: cfg(), store, handler, dedupCap: 16 });
    const port = await runner.start(0);
    const base = `http://127.0.0.1:${port}/_matrix/app/v1/transactions`;
    const bodyText = JSON.stringify({
      events: [
        {
          event_id: "$h1",
          type: "m.room.message",
          room_id: "!bridged:localhost",
          sender: "@alice:localhost",
          content: { msgtype: "m.text", body: "hi" },
        },
      ],
    });
    try {
      // Correct token in the header, no query param → 200 + dispatch.
      const ok = await fetch(`${base}/hdr-ok`, {
        method: "PUT",
        headers: { authorization: "Bearer hs-secret" },
        body: bodyText,
      });
      expect(ok.status).toBe(200);
      expect(handler.recorded).toHaveLength(1);

      // Wrong token in the header → 403, no dispatch.
      const bad = await fetch(`${base}/hdr-bad`, {
        method: "PUT",
        headers: { authorization: "Bearer wrong" },
        body: bodyText,
      });
      expect(bad.status).toBe(403);
      expect(handler.recorded).toHaveLength(1);
    } finally {
      await runner.stop();
    }
  });
});
