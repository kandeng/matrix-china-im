import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { sanitizeRemoteString } from "../src/sanitize.js";
import { admitGroupMessage } from "../src/group-admission.js";
import {
  resolveInboundTimestamp,
  isFutureSkew,
  withinCatchupWindow,
} from "../src/timestamps.js";
import { deriveIsGroup } from "../src/ids.js";
import { decideRelay, interpretPortalState } from "../src/consumer-semantics.js";
import { Deduper } from "../src/dedup.js";
import { MemoryMappingStore } from "../src/memory-store.js";
import type { Platform } from "../src/types.js";

const FIX = "test/fixtures";

// M8 reconnect-without-corruption (DEDUP-1/H.4/D.3.1): the shared golden vectors
// drive the SAME pure simulation both cores run — an ordered event stream through
// DEDUP-1 + idempotent portal upsert + inbound mark, then a FIFO outbox drain. The
// Rust wechat-bridge suite asserts the identical JSON over SqliteMappingStore.
interface ReconnectEvent {
  phase: string;
  remoteMessageId: string;
  conversationId: string;
  nowMs: number;
}
interface ReconnectOutbox {
  conversationId: string;
  payload: string;
  createdAt: number;
}
interface ReconnectInput {
  platform: Platform;
  ttlMs: number;
  drainNowMs: number;
  drainLimit: number;
  events: ReconnectEvent[];
  outbox: ReconnectOutbox[];
}
interface ReconnectExpected {
  relayed: string[];
  dropped: string[];
  portalCount: number;
  outboxOrder: string[];
}

function simulateReconnect(input: ReconnectInput): ReconnectExpected {
  const store = new MemoryMappingStore();
  const dedup = new Deduper(store, { ttlMs: input.ttlMs });
  const relayed: string[] = [];
  const dropped: string[] = [];
  for (const ev of input.events) {
    if (dedup.isInboundDuplicate(input.platform, ev.remoteMessageId, ev.nowMs)) {
      dropped.push(ev.remoteMessageId); // DEDUP-1: replay swallowed
      continue;
    }
    relayed.push(ev.remoteMessageId);
    store.upsertPortal({
      platform: input.platform,
      remoteConversationId: ev.conversationId,
      matrixRoomId: `!${ev.conversationId}:localhost`,
      createdAt: ev.nowMs,
    });
    dedup.markInbound(input.platform, ev.remoteMessageId, ev.nowMs);
  }
  for (const o of input.outbox) {
    store.outboxEnqueue({
      platform: input.platform,
      remoteConversationId: o.conversationId,
      payloadJson: o.payload,
      createdAt: o.createdAt,
      nextAttemptAt: o.createdAt,
    });
  }
  const outboxOrder = store
    .outboxDue(input.drainNowMs, input.drainLimit)
    .map((r) => r.payloadJson);
  return { relayed, dropped, portalCount: store.portalCount(), outboxOrder };
}

function loadFamily(dir: string): any[] {
  const p = join(FIX, dir);
  if (!existsSync(p)) return [];
  return readdirSync(p)
    .filter((f) => f.endsWith(".json"))
    .map((f) => JSON.parse(readFileSync(join(p, f), "utf8")));
}

describe("AMSS SANITIZE-* conformance", () => {
  for (const file of loadFamily("sanitize"))
    for (const c of file.cases)
      it(`${c.name} [${file.rules.join(",")}]`, () => {
        expect(sanitizeRemoteString(c.input, c.options)).toBe(c.expected);
      });
});

describe("AMSS GA-* conformance", () => {
  for (const file of loadFamily("group-admission"))
    for (const c of file.cases)
      it(`${c.name} [${file.rules.join(",")}]`, () => {
        expect(admitGroupMessage(c.input)).toEqual(c.expected);
      });
});

describe("AMSS TS-* conformance", () => {
  for (const file of loadFamily("timestamps"))
    for (const c of file.cases)
      it(`${c.name} [${file.rules.join(",")}]`, () => {
        const r =
          c.fn === "resolveInboundTimestamp"
            ? resolveInboundTimestamp(c.input.remoteCreatedAt, c.input.localReceiveMs)
            : c.fn === "isFutureSkew"
              ? isFutureSkew(c.input.ts, c.input.nowMs)
              : withinCatchupWindow(c.input.ts, c.input.nowMs);
        expect(r).toBe(c.expected);
      });
});

describe("AMSS ID-* conformance", () => {
  for (const file of loadFamily("ids"))
    for (const c of file.cases)
      it(`${c.name} [${file.rules.join(",")}]`, () => {
        expect(
          deriveIsGroup(
            c.input.platform,
            c.input.remoteConversationId,
            c.input.conversationType,
          ),
        ).toBe(c.expected);
      });
});

// M7: the shared consumer-relay vectors (BACKFILL-*/NOTICE-*). The exact JSON is
// asserted identically by the Rust wechat-bridge suite (Batch C) and the real
// dsh_movie consumer contract-test (Batch F) — G.6 #6 two-sided.
describe("AMSS BACKFILL-*/NOTICE-* consumer relay conformance", () => {
  for (const dir of ["backfill", "notice"])
    for (const file of loadFamily(dir))
      for (const c of file.cases)
        it(`${dir}/${c.name} [${file.rules.join(",")}]`, () => {
          expect(decideRelay(c.input.event, c.input.context)).toBe(c.expected);
        });
});

// M7: the portal-state hint vectors (PORTAL-STATE-*): never routing truth, with a
// defined neutral default for absent/null/tampered content.
describe("AMSS PORTAL-STATE-* hint conformance", () => {
  for (const file of loadFamily("portal-state"))
    for (const c of file.cases)
      it(`${c.name} [${file.rules.join(",")}]`, () => {
        expect(interpretPortalState(c.input)).toEqual(c.expected);
      });
});

// M8: reconnect-without-corruption — exactly-once relay, no portal duplication,
// and per-conversation outbox FIFO order preserved across the disconnect.
describe("AMSS RECONNECT-* conformance", () => {
  for (const file of loadFamily("reconnect"))
    for (const c of file.cases)
      it(`${c.name} [${file.rules.join(",")}]`, () => {
        expect(simulateReconnect(c.input as ReconnectInput)).toEqual(c.expected);
      });
});
