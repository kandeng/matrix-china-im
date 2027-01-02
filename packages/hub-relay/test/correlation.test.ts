import { describe, expect, it } from "vitest";
import {
  classifyEcho,
  hashBody,
  type EchoProbe,
  type OutboundCandidate,
} from "../src/correlation.js";

function probe(overrides: Partial<EchoProbe> = {}): EchoProbe {
  return {
    portalEventId: "$echo1",
    sender: "@relay-bot:example",
    body: "answer",
    originServerTs: 1_700_000_000_000,
    ...overrides,
  };
}

function cand(overrides: Partial<OutboundCandidate> = {}): OutboundCandidate {
  return {
    hubEventId: "$hub1",
    portalRoomId: "!wechat:example",
    platform: "wechat_personal",
    correlationId: "corr-1",
    outboundRemoteMessageId: null,
    portalEventId: null,
    createdAt: 1_700_000_000_000,
    ...overrides,
  };
}

describe("hashBody", () => {
  it("is a stable sha256 hex digest", () => {
    expect(hashBody("abc")).toBe(hashBody("abc"));
    expect(hashBody("abc")).not.toBe(hashBody("abd"));
    expect(hashBody("abc")).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("classifyEcho — ordered ladder (Part G)", () => {
  it("step 1: explicit correlation id match is a confident echo", () => {
    const d = classifyEcho(probe({ explicitCorrelationId: "corr-1" }), [cand()]);
    expect(d).toMatchObject({ kind: "echo", step: 1, confidence: "high" });
  });

  it("step 1 wins over step 3 when both would match", () => {
    const d = classifyEcho(
      probe({ explicitCorrelationId: "corr-A", portalEventId: "$p" }),
      [cand({ correlationId: "corr-A", portalEventId: "$other" })],
    );
    expect(d).toMatchObject({ kind: "echo", step: 1 });
  });

  it("step 2: remote message id match is a confident echo", () => {
    const d = classifyEcho(probe({ remoteMessageId: "remote-9" }), [
      cand({ outboundRemoteMessageId: "remote-9" }),
    ]);
    expect(d).toMatchObject({ kind: "echo", step: 2 });
  });

  it("step 3: portal event id match is a confident echo", () => {
    const d = classifyEcho(probe({ portalEventId: "$sent" }), [
      cand({ portalEventId: "$sent" }),
    ]);
    expect(d).toMatchObject({ kind: "echo", step: 3 });
  });

  it("multiple matches at a high-confidence step are ambiguous", () => {
    const d = classifyEcho(probe({ explicitCorrelationId: "dup" }), [
      cand({ correlationId: "dup", hubEventId: "$a" }),
      cand({ correlationId: "dup", hubEventId: "$b" }),
    ]);
    expect(d).toMatchObject({ kind: "ambiguous", step: 1 });
  });

  it("step 4: body-hash-only match is ambiguous, never suppressed", () => {
    const d = classifyEcho(probe({ body: "same text" }), [
      cand({ sentBody: "same text" }),
    ]);
    expect(d).toMatchObject({ kind: "ambiguous", step: 4 });
    if (d.kind === "ambiguous") {
      expect(d.reason).toContain("not suppressing");
    }
  });

  it("genuine when nothing matches", () => {
    const d = classifyEcho(probe({ body: "fresh inbound" }), [
      cand({ sentBody: "unrelated" }),
    ]);
    expect(d).toMatchObject({ kind: "genuine" });
  });

  it("genuine with no candidates at all", () => {
    expect(classifyEcho(probe(), [])).toMatchObject({ kind: "genuine" });
  });

  it("ignores null portalEventId keys (no false step-3 match)", () => {
    const d = classifyEcho(probe({ portalEventId: "$x" }), [
      cand({ portalEventId: null }),
    ]);
    expect(d).toMatchObject({ kind: "genuine" });
  });
});
