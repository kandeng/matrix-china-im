import { describe, it, expect } from "vitest";
import { MemoryMappingStore } from "../src/memory-store.js";

describe("MemoryMappingStore M6 extensions", () => {
  it("listPortals returns every portal ordered by (platform, remoteConversationId)", () => {
    const store = new MemoryMappingStore();
    store.upsertPortal({ platform: "wecom", remoteConversationId: "b", matrixRoomId: "!b:dom", createdAt: 1 });
    store.upsertPortal({ platform: "dingtalk", remoteConversationId: "z", matrixRoomId: "!z:dom", createdAt: 1 });
    store.upsertPortal({ platform: "wecom", remoteConversationId: "a", matrixRoomId: "!a:dom", createdAt: 1 });
    expect(store.listPortals().map((p) => `${p.platform}/${p.remoteConversationId}`)).toEqual([
      "dingtalk/z",
      "wecom/a",
      "wecom/b",
    ]);
    expect(store.listPortals()).toHaveLength(store.portalCount());
  });

  it("outboxRequeueFailed re-drives only rows sitting in backoff", () => {
    const store = new MemoryMappingStore();
    const id1 = store.outboxEnqueue({ platform: "wecom", remoteConversationId: "a", payloadJson: "{}", createdAt: 1, nextAttemptAt: 0 });
    const id2 = store.outboxEnqueue({ platform: "wecom", remoteConversationId: "b", payloadJson: "{}", createdAt: 1, nextAttemptAt: 0 });
    store.outboxUpdate(id1, 2, 10_000);
    expect(store.outboxRequeueFailed(500)).toBe(1);
    const due = store.outboxDue(500, 10);
    const r1 = due.find((r) => r.id === id1)!;
    expect(r1.attempts).toBe(0);
    expect(r1.nextAttemptAt).toBe(500);
    expect(due.find((r) => r.id === id2)!.nextAttemptAt).toBe(0);
  });
});
