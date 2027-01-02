import { describe, it, expect } from "vitest";
import { MemoryMappingStore } from "../src/memory-store.js";
import { Deduper, sendIdempotencyKey } from "../src/dedup.js";
import { reverseMapReply } from "../src/relates.js";

/**
 * verify-core-mapping (design.md Part M / M1 verifier): portal idempotency under race,
 * dedup TTL, reply reverse-map, echo filter.
 */
describe("verify-core-mapping (M1 verifier)", () => {
  it("portal idempotency under race (ID-2)", async () => {
    const s = new MemoryMappingStore();
    const results = await Promise.all(
      [0, 1, 2, 3, 4].map((i) =>
        Promise.resolve().then(() =>
          s.upsertPortal({
            platform: "dingtalk",
            remoteConversationId: "cid1",
            matrixRoomId: `!room${i}:dom`,
            createdAt: 1000 + i,
          }),
        ),
      ),
    );
    expect(s.portalCount()).toBe(1);
    expect(new Set(results.map((r) => r.matrixRoomId)).size).toBe(1);
    expect(s.getPortalByRemote("dingtalk", "cid1")?.matrixRoomId).toBe(results[0].matrixRoomId);
  });

  it("dedup TTL expiry + prune (DEDUP-1/DEDUP-5)", () => {
    const s = new MemoryMappingStore();
    const ttl = 1000;
    s.dedupMark("wecom", "m1", "in", 5000);
    expect(s.dedupCheck("wecom", "m1", "in", 5500, ttl)).toBe(true);
    expect(s.dedupCheck("wecom", "m1", "in", 6500, ttl)).toBe(false);
    expect(s.dedupPrune(6500, ttl)).toBe(1);
    expect(s.dedupCheck("wecom", "m1", "in", 6500, ttl)).toBe(false);
  });

  it("reply reverse-map (QUOTE-1/QUOTE-3)", () => {
    const s = new MemoryMappingStore();
    s.putEventMapping({ platform: "dingtalk", remoteMessageId: "R1", matrixEventId: "$E1", direction: "in", createdAt: 1 });
    expect(s.getMatrixEventId("dingtalk", "R1")).toBe("$E1");
    expect(reverseMapReply(s, "$E1")).toBe("R1");
    expect(reverseMapReply(s, "$nope")).toBe(null);
  });

  it("echo filter (DEDUP-2) + idempotency key (DEDUP-4)", () => {
    const s = new MemoryMappingStore();
    const d = new Deduper(s, { ttlMs: 1000 });
    d.markOutboundEcho("wecom", "S1", 100);
    expect(d.isOwnEcho("wecom", "S1", 150)).toBe(true);
    expect(d.isOwnEcho("wecom", "S2", 150)).toBe(false);
    const k1 = sendIdempotencyKey("scope", "peer", "logical");
    expect(k1).toBe(sendIdempotencyKey("scope", "peer", "logical"));
    expect(k1).toMatch(/^[a-f0-9]{64}$/);
  });
});
