/**
 * Echo correlation ladder (design02 Part G).
 *
 * When the relay sends a hub reply into a portal room, the bridge mirrors it back
 * into the portal timeline as an inbound event. Left unchecked, the relay would
 * re-forward its own outbound as a brand-new inbound message (an echo loop). This
 * module classifies an inbound portal event against the relay's recent outbound
 * candidates using an **ordered confidence ladder**:
 *
 *   1. explicit correlation metadata (a relay stamp echoed back) — high;
 *   2. remote message id (the platform's own id) — high;
 *   3. Matrix event id (the portal event id Synapse returned for our send) — high;
 *   4. body hash + timestamp + sender — **low confidence**.
 *
 * Rules (Part G):
 *   - a step that yields **exactly one** candidate at steps 1–3 is a confident
 *     `echo` and may be suppressed;
 *   - **multiple** matches at any step, or **any** match that only the low-
 *     confidence step 4 finds, is `ambiguous` — the relay NEVER auto-suppresses an
 *     ambiguous case (it logs and lets the message through, because dropping a
 *     real inbound is worse than a rare duplicate);
 *   - no match at any step is `genuine` inbound.
 *
 * Pure + total: no I/O, no clock.
 */
import { createHash } from "node:crypto";
import type { Platform } from "@matrix-china-im/core";

/** The inbound portal event being tested for echo-ness. */
export interface EchoProbe {
  portalEventId: string;
  sender: string;
  body: string;
  originServerTs: number;
  /** Step 1: an explicit correlation id the relay stamped and got echoed back. */
  explicitCorrelationId?: string | null;
  /** Step 2: the platform's remote message id, when the bridge surfaced one. */
  remoteMessageId?: string | null;
}

/** A recent outbound send the probe might be an echo of. */
export interface OutboundCandidate {
  hubEventId: string;
  portalRoomId: string;
  platform: Platform;
  correlationId: string;
  /** Step 2 key: the remote message id the bridge reported for our send. */
  outboundRemoteMessageId: string | null;
  /** Step 3 key: the portal event id Synapse returned for our send. */
  portalEventId: string | null;
  /** Step 4 key: the body we actually sent (for the low-confidence hash). */
  sentBody?: string | null;
  createdAt: number;
}

/** Which ladder step produced the verdict. */
export type CorrelationStep = 1 | 2 | 3 | 4;

export type EchoClassification =
  | { kind: "echo"; candidate: OutboundCandidate; step: CorrelationStep; confidence: "high" }
  | { kind: "ambiguous"; candidates: OutboundCandidate[]; step: CorrelationStep; reason: string }
  | { kind: "genuine"; reason: string };

/** sha256 hex of a body (step-4 low-confidence key). */
export function hashBody(body: string): string {
  return createHash("sha256").update(body, "utf8").digest("hex");
}

function unique<T>(matches: T[]): T | null {
  return matches.length === 1 ? matches[0] : null;
}

/**
 * Classify an inbound probe against the outbound candidates using the ordered
 * ladder. Pure + total. Callers MUST log `ambiguous` verdicts and let the message
 * through (Part G — never silently drop real inbound).
 */
export function classifyEcho(
  probe: EchoProbe,
  candidates: OutboundCandidate[],
): EchoClassification {
  // Step 1: explicit correlation metadata.
  const explicit = probe.explicitCorrelationId;
  if (typeof explicit === "string" && explicit !== "") {
    const matches = candidates.filter((c) => c.correlationId === explicit);
    const one = unique(matches);
    if (one) return { kind: "echo", candidate: one, step: 1, confidence: "high" };
    if (matches.length > 1) {
      return {
        kind: "ambiguous",
        candidates: matches,
        step: 1,
        reason: `explicit correlation id "${explicit}" matched ${matches.length} outbound rows`,
      };
    }
  }

  // Step 2: remote message id.
  const remote = probe.remoteMessageId;
  if (typeof remote === "string" && remote !== "") {
    const matches = candidates.filter((c) => c.outboundRemoteMessageId === remote);
    const one = unique(matches);
    if (one) return { kind: "echo", candidate: one, step: 2, confidence: "high" };
    if (matches.length > 1) {
      return {
        kind: "ambiguous",
        candidates: matches,
        step: 2,
        reason: `remote message id "${remote}" matched ${matches.length} outbound rows`,
      };
    }
  }

  // Step 3: Matrix (portal) event id.
  const matches3 = candidates.filter(
    (c) => c.portalEventId !== null && c.portalEventId === probe.portalEventId,
  );
  const one3 = unique(matches3);
  if (one3) return { kind: "echo", candidate: one3, step: 3, confidence: "high" };
  if (matches3.length > 1) {
    return {
      kind: "ambiguous",
      candidates: matches3,
      step: 3,
      reason: `portal event id "${probe.portalEventId}" matched ${matches3.length} outbound rows`,
    };
  }

  // Step 4: body hash + ts + sender — LOW confidence. Never auto-suppress: any
  // match here is ambiguous (Part G).
  const probeHash = hashBody(probe.body);
  const matches4 = candidates.filter(
    (c) => typeof c.sentBody === "string" && hashBody(c.sentBody) === probeHash,
  );
  if (matches4.length > 0) {
    return {
      kind: "ambiguous",
      candidates: matches4,
      step: 4,
      reason:
        `body hash matched ${matches4.length} outbound row(s) but no high-confidence key ` +
        `(correlation id / remote id / event id) matched — treating as ambiguous, not suppressing`,
    };
  }

  return { kind: "genuine", reason: "no correlation key matched any outbound row" };
}
