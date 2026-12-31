/**
 * M7 Batch E — the bridge-side DSH-Movie **consumer contract-test** (DESIGN.md
 * Part J nuance 4 / G.6 #6, AMSS `BACKFILL-*` / `NOTICE-*` / `PORTAL-STATE-*`).
 *
 * G.6 #6 is proven **two-sided**: this is the *bridge* half. A simulated portal
 * injects the scripted event sequence a bridge actually emits — normal
 * `m.room.message` turns, `im.matrix_china.backfill: true` history, the bridge's
 * own `m.notice` feedback, and a tampered `im.matrix_china.portal` hint — against
 * a **stub responder** that obeys the published consumer contract. The stub MUST
 * reply only to actionable human turns and stay silent for backfill / `m.notice`
 * / portal-state. The *real-consumer* half lives in `dsh_movie` (Batch F) and is
 * driven by the **exact same golden vectors** (`test/fixtures/{backfill,notice,
 * portal-state}`), so a drift on either side fails CI.
 *
 * The stub applies the reference semantics from `src/consumer-semantics.ts`
 * ({@link decideRelay} / {@link interpretPortalState}) — the single source of
 * truth also asserted by the TS + Rust conformance suites.
 */
import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import {
  BACKFILL_MARKER,
  PORTAL_STATE_EVENT_TYPE,
  NEUTRAL_PORTAL_HINT,
  decideRelay,
  interpretPortalState,
  type ConsumerEvent,
  type RelayContext,
  type PortalHint,
} from "../src/consumer-semantics.js";

const FIX = "test/fixtures";

function loadFamily(dir: string): any[] {
  const p = join(FIX, dir);
  if (!existsSync(p)) return [];
  return readdirSync(p)
    .filter((f) => f.endsWith(".json"))
    .map((f) => JSON.parse(readFileSync(join(p, f), "utf8")));
}

/**
 * A stub of the DSH-Movie consumer agent (the bridge-side half of the G.6 #6
 * two-sided contract). It applies the SAME reference semantics the real consumer
 * owes the bridges and replies ONLY to an actionable human turn:
 *  - a portal-state event is recorded as a hint but is NEVER a turn
 *    (PORTAL-STATE-1) and never routed on (degrade-safe, PORTAL-STATE-4);
 *  - backfill (BACKFILL-2), `m.notice` (NOTICE-2), stale (BACKFILL-4),
 *    unsupported-msgtype, and empty turns produce zero replies.
 */
class StubDshMovieResponder {
  /** One entry per actionable turn the agent answered. */
  readonly replies: string[] = [];
  /** Every portal-state hint the agent observed (never authoritative). */
  readonly hints: PortalHint[] = [];

  /** Consume one portal event exactly as the real DSH-Movie consumer would. */
  onEvent(event: ConsumerEvent, context: RelayContext = {}): void {
    if (event.type === PORTAL_STATE_EVENT_TYPE) {
      this.hints.push(interpretPortalState(event.content));
      return; // a hint, never a turn
    }
    if (decideRelay(event, context) === "relay") {
      this.replies.push(`reply:${String(event.content.body ?? "")}`);
    }
  }
}

describe("DSH-Movie contract — stub responder over the shared BACKFILL-*/NOTICE-* vectors", () => {
  for (const dir of ["backfill", "notice"])
    for (const file of loadFamily(dir))
      for (const c of file.cases)
        it(
          `${dir}/${c.name}: ${c.expected === "relay" ? "replies" : "stays silent"} [${file.rules.join(",")}]`,
          () => {
            const responder = new StubDshMovieResponder();
            responder.onEvent(c.input.event, c.input.context);
            expect(responder.replies).toHaveLength(c.expected === "relay" ? 1 : 0);
          },
        );
});

describe("DSH-Movie contract — PORTAL-STATE-* is a hint, never an actionable turn", () => {
  for (const file of loadFamily("portal-state"))
    for (const c of file.cases)
      it(`${c.name}: no reply + non-authoritative hint [${file.rules.join(",")}]`, () => {
        const responder = new StubDshMovieResponder();
        responder.onEvent({ type: PORTAL_STATE_EVENT_TYPE, content: c.input });
        expect(responder.replies).toHaveLength(0);
        expect(responder.hints).toHaveLength(1);
        expect(responder.hints[0]).toEqual(c.expected);
        expect(responder.hints[0].authoritative).toBe(false);
      });
});

describe("DSH-Movie contract — a full scripted portal timeline (Part J nuance 4)", () => {
  it("answers only the actionable human turns; never loops on backfill / m.notice / portal-state", () => {
    // One portal timeline assembled from the shared fixtures: the normal turns,
    // the backfill replays, and the bridge's own m.notice feedback — exactly the
    // events a bridge emits into a portal DSH-Movie has joined.
    const relayCases = [...loadFamily("backfill"), ...loadFamily("notice")].flatMap(
      (f) => f.cases,
    );
    const portalCases = loadFamily("portal-state").flatMap((f) => f.cases);

    const responder = new StubDshMovieResponder();
    for (const c of relayCases) responder.onEvent(c.input.event, c.input.context);

    // A tampered portal-state hint injected mid-stream (PORTAL-STATE-4): the
    // agent must degrade it to neutral and never treat it as routing truth.
    const tampered = portalCases.find(
      (c) => c.name === "tampered-malformed-degrades-to-neutral",
    );
    expect(tampered).toBeDefined();
    responder.onEvent({ type: PORTAL_STATE_EVENT_TYPE, content: tampered.input });

    // Replies == exactly the actionable ("relay") turns; every backfill/notice
    // case stayed silent (no bot↔bot / bridge↔bridge loop, NOTICE-3).
    const actionable = relayCases.filter((c) => c.expected === "relay");
    expect(actionable.length).toBeGreaterThan(0);
    expect(responder.replies).toHaveLength(actionable.length);

    // Every observed hint is non-authoritative; the tampered one is neutral.
    expect(responder.hints.every((h) => h.authoritative === false)).toBe(true);
    expect(responder.hints.at(-1)).toEqual(NEUTRAL_PORTAL_HINT);
  });

  it("treats a backfill-marked turn as delivered-but-never-a-turn even when fresh", () => {
    // BACKFILL-1/2: the marker wins over freshness — a recent-but-marked event is
    // history/context, not an actionable turn.
    const responder = new StubDshMovieResponder();
    responder.onEvent(
      {
        type: "m.room.message",
        origin_server_ts: 9999,
        content: { msgtype: "m.text", body: "fresh but backfilled", [BACKFILL_MARKER]: true },
      },
      { botJoinedAt: 1000 },
    );
    expect(responder.replies).toHaveLength(0);
  });
});
