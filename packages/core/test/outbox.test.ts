import { describe, it, expect } from "vitest";
import { backoffDelay, CircuitBreaker, Outbox, DEFAULT_OUTBOX_CONFIG } from "../src/outbox.js";
import { MemoryMappingStore } from "../src/memory-store.js";

describe("outbox", () => {
  it("backoff is exponential, capped, jittered (ERR-2)", () => {
    const cfg = DEFAULT_OUTBOX_CONFIG;
    const d1 = backoffDelay(1, cfg, () => 0.5);
    const d2 = backoffDelay(2, cfg, () => 0.5);
    const d3 = backoffDelay(3, cfg, () => 0.5);
    expect(d2).toBeGreaterThan(d1);
    expect(d3).toBeGreaterThanOrEqual(d2);
    expect(backoffDelay(50, cfg, () => 1)).toBeLessThanOrEqual(cfg.maxDelayMs);
  });

  it("circuit breaker opens after threshold, half-opens after cooldown (ERR-3)", () => {
    const b = new CircuitBreaker({ threshold: 2, cooldownMs: 1000 });
    expect(b.allow(0)).toBe(true);
    b.onFailure(0);
    b.onFailure(0);
    expect(b.allow(0)).toBe(false);
    expect(b.allow(1001)).toBe(true);
    b.onSuccess();
    expect(b.allow(1001)).toBe(true);
  });

  it("FIFO drain retries a retriable failure then succeeds", async () => {
    const s = new MemoryMappingStore();
    let now = 0;
    const ob = new Outbox(s, DEFAULT_OUTBOX_CONFIG, () => now, () => 0.5);
    ob.enqueue("dingtalk", "cid", JSON.stringify({ t: 1 }));
    let calls = 0;
    await ob.drain(async () => {
      calls++;
      return { ok: false, retriable: true, errorCode: "net" };
    });
    expect(calls).toBe(1);
    now = 100_000;
    await ob.drain(async () => {
      calls++;
      return { ok: true, retriable: false, remoteMessageId: "S" };
    });
    expect(calls).toBe(2);
    expect(s.outboxDue(100_000, 10).length).toBe(0);
  });
});
