import { describe, it, expect } from "vitest";
import { rmSync } from "node:fs";
import type { RelayStore } from "../src/store/relay-store.js";
import { MemoryRelayStore } from "../src/store/memory-store.js";
import { SqliteRelayStore } from "../src/store/sqlite-store.js";

/**
 * One contract suite, run against BOTH impls (design02 Part I). The SQLite impl
 * must match the memory reference exactly — mirroring core's store conformance.
 */
function runContract(name: string, make: () => RelayStore): void {
  describe(`RelayStore contract (${name})`, () => {
    it("round-trips and updates the /sync cursor", () => {
      const s = make();
      expect(s.getSyncState()).toBeNull();
      s.putSyncState("batch1", 1000);
      expect(s.getSyncState()).toEqual({ nextBatch: "batch1", sinceTs: 1000 });
      s.putSyncState("batch2", 2000);
      expect(s.getSyncState()).toEqual({ nextBatch: "batch2", sinceTs: 2000 });
      s.close();
    });

    it("dedups seen events and prunes by TTL", () => {
      const s = make();
      expect(s.hasSeen("$a")).toBe(false);
      s.markSeen("$a", 1000);
      expect(s.hasSeen("$a")).toBe(true);
      // within TTL -> kept; beyond TTL -> pruned
      expect(s.pruneSeen(1000 + 500, 1000)).toBe(0);
      expect(s.hasSeen("$a")).toBe(true);
      expect(s.pruneSeen(1000 + 1500, 1000)).toBe(1);
      expect(s.hasSeen("$a")).toBe(false);
      s.close();
    });

    it("maps portal events to hub events both ways", () => {
      const s = make();
      s.putHubMap({
        portalEventId: "$p1", hubEventId: "$h1", portalRoomId: "!aaa:dom",
        hubRoomId: "!hub:dom", platform: "wecom", remoteConversationId: "rc1",
        createdAt: 10,
      });
      expect(s.getHubMapByPortalEvent("$p1")?.hubEventId).toBe("$h1");
      expect(s.getHubMapByHubEvent("$h1")?.portalEventId).toBe("$p1");
      expect(s.getHubMapByPortalEvent("$nope")).toBeNull();
      s.close();
    });

    it("stores outbound rows and resolves by correlation / portal event", () => {
      const s = make();
      s.enqueueOutbound({
        hubEventId: "$h1", portalRoomId: "!aaa:dom", platform: "wecom",
        originalHubSender: "@alice:dom", originalHubEventId: "$h1",
        correlationId: "corr-1", outboundRemoteMessageId: null, portalEventId: null,
        state: "queued", attempts: 0, nextAttemptAt: 100, createdAt: 100,
      });
      expect(s.getOutbound("$h1")?.state).toBe("queued");
      expect(s.getOutboundByCorrelation("corr-1")?.hubEventId).toBe("$h1");
      expect(s.getOutboundByPortalEvent("$pX")).toBeNull();
      s.updateOutbound("$h1", { state: "posted_to_portal", portalEventId: "$p9" });
      expect(s.getOutbound("$h1")?.state).toBe("posted_to_portal");
      expect(s.getOutboundByPortalEvent("$p9")?.hubEventId).toBe("$h1");
      s.close();
    });

    it("lists only due, still-retriable outbound rows FIFO", () => {
      const s = make();
      const base = {
        portalRoomId: "!aaa:dom", platform: "wecom" as const,
        originalHubSender: "@alice:dom", outboundRemoteMessageId: null,
        portalEventId: null, attempts: 0,
      };
      s.enqueueOutbound({ ...base, hubEventId: "$due", originalHubEventId: "$due", correlationId: "c1", state: "queued", nextAttemptAt: 50, createdAt: 1 });
      s.enqueueOutbound({ ...base, hubEventId: "$future", originalHubEventId: "$future", correlationId: "c2", state: "queued", nextAttemptAt: 5000, createdAt: 2 });
      s.enqueueOutbound({ ...base, hubEventId: "$done", originalHubEventId: "$done", correlationId: "c3", state: "posted_to_portal", nextAttemptAt: 0, createdAt: 3 });
      s.enqueueOutbound({ ...base, hubEventId: "$retry", originalHubEventId: "$retry", correlationId: "c4", state: "failed_retriable", nextAttemptAt: 40, createdAt: 4 });
      const due = s.listOutboundDue(100, 10).map((r) => r.hubEventId);
      // $done (terminal) and $future (not due) excluded; FIFO by createdAt
      expect(due).toEqual(["$due", "$retry"]);
      s.close();
    });

    it("groups portals under a hub and removes them", () => {
      const s = make();
      s.putHubPortal({ hubRoomId: "!hub:dom", portalRoomId: "!aaa:dom", platform: "wecom", remoteConversationId: "rc1" });
      s.putHubPortal({ hubRoomId: "!hub:dom", portalRoomId: "!ccc:dom", platform: "dingtalk", remoteConversationId: null });
      expect(s.getHubPortal("!aaa:dom")?.platform).toBe("wecom");
      expect(s.listHubPortals("!hub:dom").map((r) => r.platform)).toEqual(["dingtalk", "wecom"]);
      s.removeHubPortal("!aaa:dom");
      expect(s.getHubPortal("!aaa:dom")).toBeNull();
      expect(s.listHubPortals("!hub:dom")).toHaveLength(1);
      s.close();
    });

    it("persists idempotent hub_state", () => {
      const s = make();
      expect(s.getHubState("!hub:dom")).toBeNull();
      s.putHubState({ hubRoomId: "!hub:dom", createdBy: "@bot:dom", createdAt: 7, botTokenId: "tok" });
      expect(s.getHubState("!hub:dom")).toEqual({ hubRoomId: "!hub:dom", createdBy: "@bot:dom", createdAt: 7, botTokenId: "tok" });
      s.close();
    });

    it("records and lists dead letters in order", () => {
      const s = make();
      const id1 = s.addDeadLetter("{\"a\":1}", "terminal", 100);
      const id2 = s.addDeadLetter("{\"a\":2}", "terminal", 200);
      expect(id2).toBeGreaterThan(id1);
      const rows = s.listDeadLetter(10);
      expect(rows).toHaveLength(2);
      expect(rows[0]?.reason).toBe("terminal");
      expect(rows[1]?.failedAt).toBe(200);
      s.close();
    });
  });
}

runContract("memory", () => new MemoryRelayStore());
runContract("sqlite", () => new SqliteRelayStore(":memory:"));

describe("SqliteRelayStore durability", () => {
  it("survives a reopen on the same file (next_batch + mappings persist)", () => {
    const path = `/tmp/hub-relay-store-${process.pid}-${Date.now()}.db`;
    const a = new SqliteRelayStore(path);
    a.putSyncState("batch-persist", 42);
    a.putHubMap({
      portalEventId: "$p", hubEventId: "$h", portalRoomId: "!aaa:dom",
      hubRoomId: "!hub:dom", platform: "dingtalk", remoteConversationId: null, createdAt: 1,
    });
    a.close();
    const b = new SqliteRelayStore(path);
    expect(b.getSyncState()).toEqual({ nextBatch: "batch-persist", sinceTs: 42 });
    expect(b.getHubMapByPortalEvent("$p")?.hubEventId).toBe("$h");
    b.close();
    // best-effort cleanup of the scratch db + WAL sidecars
    for (const suffix of ["", "-wal", "-shm"]) {
      try { rmSync(path + suffix, { force: true }); } catch { /* ignore */ }
    }
  });
});
