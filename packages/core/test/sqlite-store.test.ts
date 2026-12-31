import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { SqliteMappingStore } from "../src/sqlite-store.js";
import type { PortalRow, GhostRow } from "../src/store.js";

let store: SqliteMappingStore;
beforeEach(() => { store = new SqliteMappingStore(":memory:"); });
afterEach(() => { store.close(); });

const portal = (room: string): PortalRow => ({
  platform: "wechat_personal", remoteConversationId: "c1@chatroom", matrixRoomId: room, createdAt: 1000,
});

describe("SqliteMappingStore (Part H)", () => {
  it("portal upsert is idempotent / first-writer-wins", () => {
    const a = store.upsertPortal(portal("!first:dom"));
    const b = store.upsertPortal(portal("!second:dom"));
    expect(a.matrixRoomId).toBe("!first:dom");
    expect(b.matrixRoomId).toBe("!first:dom");
    expect(store.portalCount()).toBe(1);
    expect(store.getPortalByRoom("!first:dom")?.remoteConversationId).toBe("c1@chatroom");
    expect(store.getPortalByRemote("wechat_personal", "c1@chatroom")?.matrixRoomId).toBe("!first:dom");
  });

  it("portal upsert is race-safe under concurrent first writers", async () => {
    const results = await Promise.all([
      Promise.resolve().then(() => store.upsertPortal(portal("!r1:dom"))),
      Promise.resolve().then(() => store.upsertPortal(portal("!r2:dom"))),
      Promise.resolve().then(() => store.upsertPortal(portal("!r3:dom"))),
    ]);
    expect(new Set(results.map((r) => r.matrixRoomId)).size).toBe(1);
    expect(store.portalCount()).toBe(1);
  });

  it("ghost upsert keeps first matrix_user_id but refreshes profile fields", () => {
    const g1: GhostRow = { platform: "wecom", remoteUserId: "u1", matrixUserId: "@wc_u1:dom", displayName: "Old", avatarUrl: null, updatedAt: 1, lastSeenAt: 1 };
    store.upsertGhost(g1);
    const g2: GhostRow = { ...g1, matrixUserId: "@SHOULD_NOT_WIN:dom", displayName: "New", avatarUrl: "mxc://x/y", updatedAt: 2, lastSeenAt: 2 };
    const got = store.upsertGhost(g2);
    expect(got.matrixUserId).toBe("@wc_u1:dom");
    expect(got.displayName).toBe("New");
    expect(got.avatarUrl).toBe("mxc://x/y");
    expect(got.lastSeenAt).toBe(2);
  });

  it("event mapping round-trips both directions", () => {
    store.putEventMapping({ platform: "dingtalk", remoteMessageId: "m1", matrixEventId: "$e1", direction: "in", createdAt: 5 });
    expect(store.getMatrixEventId("dingtalk", "m1")).toBe("$e1");
    expect(store.getRemoteMessageId("$e1")).toEqual({ platform: "dingtalk", remoteMessageId: "m1" });
    expect(store.getRemoteMessageId("$nope")).toBeNull();
  });

  it("dedup honours TTL and prune count", () => {
    store.dedupMark("wechat_personal", "m1", "in", 1000);
    expect(store.dedupCheck("wechat_personal", "m1", "in", 1500, 1000)).toBe(true);
    expect(store.dedupCheck("wechat_personal", "m1", "in", 3000, 1000)).toBe(false);
    store.dedupMark("wechat_personal", "m2", "in", 1000);
    expect(store.dedupPrune(3000, 1000)).toBe(2);
    expect(store.dedupPrune(3000, 1000)).toBe(0);
  });

  it("outbox drains per-conversation FIFO and respects next_attempt_at", () => {
    store.outboxEnqueue({ platform: "wecom", remoteConversationId: "b", payloadJson: '{"n":1}', createdAt: 10, nextAttemptAt: 0 });
    store.outboxEnqueue({ platform: "wecom", remoteConversationId: "a", payloadJson: '{"n":2}', createdAt: 20, nextAttemptAt: 0 });
    const id3 = store.outboxEnqueue({ platform: "wecom", remoteConversationId: "a", payloadJson: '{"n":3}', createdAt: 5, nextAttemptAt: 100 });
    const due = store.outboxDue(50, 10);
    expect(due.map((r) => r.remoteConversationId)).toEqual(["a", "b"]);
    expect(due[0].payloadJson).toBe('{"n":2}');
    expect(due.some((r) => r.id === id3)).toBe(false);
    store.outboxUpdate(due[0].id, 3, 999);
    expect(store.outboxDue(50, 10).find((r) => r.id === due[0].id)).toBeUndefined();
    store.outboxRemove(due[1].id);
    expect(store.outboxDue(50, 10).length).toBe(0);
  });

  it("session round-trips with last-writer-wins", () => {
    store.putSession({ platform: "dingtalk", accountId: "acct", stateJson: '{"cursor":1}', updatedAt: 1 });
    store.putSession({ platform: "dingtalk", accountId: "acct", stateJson: '{"cursor":2}', updatedAt: 2 });
    expect(store.getSession("dingtalk", "acct")?.stateJson).toBe('{"cursor":2}');
    expect(store.getSession("dingtalk", "nope")).toBeNull();
  });

  it("listPortals returns every portal ordered by (platform, remoteConversationId) (M6)", () => {
    store.upsertPortal({ platform: "wecom", remoteConversationId: "b", matrixRoomId: "!b:dom", createdAt: 1 });
    store.upsertPortal({ platform: "dingtalk", remoteConversationId: "z", matrixRoomId: "!z:dom", createdAt: 1 });
    store.upsertPortal({ platform: "wecom", remoteConversationId: "a", matrixRoomId: "!a:dom", createdAt: 1 });
    expect(store.listPortals().map((p) => `${p.platform}/${p.remoteConversationId}`)).toEqual([
      "dingtalk/z",
      "wecom/a",
      "wecom/b",
    ]);
  });

  it("outboxRequeueFailed re-drives only rows sitting in backoff (M6)", () => {
    const id1 = store.outboxEnqueue({ platform: "wecom", remoteConversationId: "a", payloadJson: "{}", createdAt: 1, nextAttemptAt: 0 });
    const id2 = store.outboxEnqueue({ platform: "wecom", remoteConversationId: "b", payloadJson: "{}", createdAt: 1, nextAttemptAt: 0 });
    store.outboxUpdate(id1, 2, 10_000); // failed twice, parked in backoff
    expect(store.outboxRequeueFailed(500)).toBe(1);
    const due = store.outboxDue(500, 10);
    const r1 = due.find((r) => r.id === id1)!;
    expect(r1.attempts).toBe(0);
    expect(r1.nextAttemptAt).toBe(500);
    expect(due.find((r) => r.id === id2)!.nextAttemptAt).toBe(0); // untouched (never failed)
  });
});
