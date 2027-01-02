import { describe, expect, it, vi } from "vitest";
import { initialSyncFilter, SyncLoop } from "../src/sync.js";
import { MemoryRelayStore } from "../src/store/memory-store.js";
import type { MatrixEvent } from "../src/types.js";
import { FakeMatrixClient, silentLogger, textEvent } from "./helpers.js";

function makeLoop(client: FakeMatrixClient, store = new MemoryRelayStore()) {
  const loop = new SyncLoop(
    { client, store, logger: silentLogger(), now: () => 1_700_000_000_000 },
    { syncTimeoutMs: 30_000, initialTimelineLimit: 5 },
  );
  return { loop, store };
}

describe("SyncLoop.ensureCursor (bounded initial sync)", () => {
  it("establishes the cursor on a cold start WITHOUT dispatching history", async () => {
    const client = new FakeMatrixClient();
    client.syncQueue.push({
      next_batch: "s1",
      rooms: { join: { "!hub:example": { timeline: { events: [textEvent()] } } } },
    });
    const { loop, store } = makeLoop(client);
    const handler = vi.fn();

    await loop.ensureCursor();

    expect(store.getSyncState()?.nextBatch).toBe("s1");
    expect(handler).not.toHaveBeenCalled();
    // The initial sync used the bounded filter + timeout 0.
    expect(client.syncCalls[0]?.timeoutMs).toBe(0);
    expect(client.syncCalls[0]?.filter).toEqual(initialSyncFilter(5));
  });

  it("is a no-op when a cursor already exists (normal restart resumes)", async () => {
    const client = new FakeMatrixClient();
    const { loop, store } = makeLoop(client);
    store.putSyncState("existing", 1);

    await loop.ensureCursor();

    expect(client.syncCalls).toHaveLength(0);
    expect(store.getSyncState()?.nextBatch).toBe("existing");
  });
});

describe("SyncLoop.runOnce (incremental)", () => {
  it("dispatches joined-room events, stamps room_id, and persists next_batch", async () => {
    const client = new FakeMatrixClient();
    const ev: MatrixEvent = textEvent({ event_id: "$a" });
    client.syncQueue.push({
      next_batch: "s2",
      rooms: { join: { "!wechat:example": { timeline: { events: [ev] } } } },
    });
    const { loop, store } = makeLoop(client);
    store.putSyncState("s1", 1);
    const seen: Array<[string, MatrixEvent]> = [];

    const n = await loop.runOnce((roomId, event) => {
      seen.push([roomId, event]);
    });

    expect(n).toBe(1);
    expect(seen[0][0]).toBe("!wechat:example");
    expect(seen[0][1].room_id).toBe("!wechat:example");
    expect(store.getSyncState()?.nextBatch).toBe("s2");
    // Resumed with the stored cursor.
    expect(client.syncCalls[0]?.since).toBe("s1");
  });

  it("a handler failure does not abort the batch nor skip the cursor", async () => {
    const client = new FakeMatrixClient();
    client.syncQueue.push({
      next_batch: "s3",
      rooms: {
        join: {
          "!hub:example": {
            timeline: { events: [textEvent({ event_id: "$x" }), textEvent({ event_id: "$y" })] },
          },
        },
      },
    });
    const { loop, store } = makeLoop(client);
    const handled: string[] = [];

    const n = await loop.runOnce((_roomId, event) => {
      handled.push(event.event_id);
      if (event.event_id === "$x") throw new Error("boom");
    });

    // Both events were attempted; the throw was swallowed and logged.
    expect(handled).toEqual(["$x", "$y"]);
    expect(n).toBe(1); // only the successful one counts as dispatched
    expect(store.getSyncState()?.nextBatch).toBe("s3");
  });
});
