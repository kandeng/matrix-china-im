import { describe, it, expect } from "vitest";
import { computeHealth, computeAdapterHealth } from "../src/health.js";

const NOW = 1_000_000;
const THRESHOLD = 30_000;

function base() {
  return { synapse: true, ffmpeg: true, nowMs: NOW, stallThresholdMs: THRESHOLD };
}

describe("computeAdapterHealth (I.1)", () => {
  it("ok when connected with a fresh event", () => {
    const h = computeAdapterHealth(
      { connected: true, accounts: 1, lastEventAt: NOW - 1000 },
      NOW,
      THRESHOLD,
    );
    expect(h.status).toBe("ok");
  });

  it("stalled when disconnected", () => {
    const h = computeAdapterHealth({ connected: false, accounts: 0 }, NOW, THRESHOLD);
    expect(h.status).toBe("stalled");
  });

  it("stalled when logged out even if connected", () => {
    const h = computeAdapterHealth(
      { connected: true, loggedOut: true, accounts: 1 },
      NOW,
      THRESHOLD,
    );
    expect(h.status).toBe("stalled");
    expect(h.loggedOut).toBe(true);
  });

  it("silence alone is NOT a stall (probe healthy)", () => {
    const h = computeAdapterHealth(
      { connected: true, accounts: 1, lastEventAt: NOW - THRESHOLD * 10, probeFailing: false },
      NOW,
      THRESHOLD,
    );
    expect(h.status).toBe("ok");
  });

  it("stalled when stale AND probe failing", () => {
    const h = computeAdapterHealth(
      { connected: true, accounts: 1, lastEventAt: NOW - THRESHOLD * 10, probeFailing: true },
      NOW,
      THRESHOLD,
    );
    expect(h.status).toBe("stalled");
  });

  it("exposes optional metrics as null when absent", () => {
    const h = computeAdapterHealth({ connected: true, accounts: 2 }, NOW, THRESHOLD);
    expect(h.cursorLag).toBeNull();
    expect(h.outboxDepth).toBeNull();
    expect(h.inflightJobs).toBeNull();
    expect(h.lastEventAt).toBeNull();
  });
});

describe("computeHealth (overall)", () => {
  it("ok → http 200 when synapse up and all adapters ok", () => {
    const r = computeHealth({
      ...base(),
      adapters: { dingtalk: { connected: true, accounts: 1, lastEventAt: NOW } },
    });
    expect(r.status).toBe("ok");
    expect(r.httpStatus).toBe(200);
  });

  it("degraded → http 503 when synapse down (start-anyway, I.2)", () => {
    const r = computeHealth({
      ...base(),
      synapse: false,
      adapters: { dingtalk: { connected: true, accounts: 1 } },
    });
    expect(r.status).toBe("degraded");
    expect(r.httpStatus).toBe(503);
    expect(r.synapse).toBe(false);
  });

  it("stalled → http 503 when any adapter stalls (worst wins)", () => {
    const r = computeHealth({
      ...base(),
      synapse: false,
      adapters: {
        dingtalk: { connected: true, accounts: 1 },
        wecom: { connected: false, accounts: 0 },
      },
    });
    expect(r.status).toBe("stalled");
    expect(r.httpStatus).toBe(503);
  });

  it("ffmpeg:false does not by itself degrade status (I.4)", () => {
    const r = computeHealth({
      ...base(),
      ffmpeg: false,
      adapters: { dingtalk: { connected: true, accounts: 1 } },
    });
    expect(r.status).toBe("ok");
    expect(r.ffmpeg).toBe(false);
  });

  it("ffmpeg defaults to true when omitted", () => {
    const r = computeHealth({
      synapse: true,
      nowMs: NOW,
      stallThresholdMs: THRESHOLD,
      adapters: {},
    });
    expect(r.ffmpeg).toBe(true);
    expect(r.adapters).toEqual({});
  });
});
