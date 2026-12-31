import { describe, it, expect } from "vitest";
import {
  BACKFILL_MARKER,
  PORTAL_STATE_EVENT_TYPE,
  NEUTRAL_PORTAL_HINT,
  markBackfill,
  isBackfill,
  decideRelay,
  interpretPortalState,
} from "../src/index.js";

describe("BACKFILL-1 marker constant + tagging helper", () => {
  it("uses the AMSS-specified marker key and portal-state event type", () => {
    expect(BACKFILL_MARKER).toBe("im.matrix_china.backfill");
    expect(PORTAL_STATE_EVENT_TYPE).toBe("im.matrix_china.portal");
  });

  it("markBackfill stamps the marker without mutating the input", () => {
    const original = { msgtype: "m.text", body: "history" };
    const tagged = markBackfill(original);
    expect(tagged).toEqual({ msgtype: "m.text", body: "history", [BACKFILL_MARKER]: true });
    expect(original).toEqual({ msgtype: "m.text", body: "history" }); // unchanged
    expect(isBackfill(tagged)).toBe(true);
    expect(isBackfill(original)).toBe(false);
  });

  it("isBackfill is false for absent / non-true markers and undefined content", () => {
    expect(isBackfill(undefined)).toBe(false);
    expect(isBackfill({})).toBe(false);
    expect(isBackfill({ [BACKFILL_MARKER]: "true" })).toBe(false); // must be boolean true
    expect(isBackfill({ [BACKFILL_MARKER]: false })).toBe(false);
  });
});

describe("decideRelay (consumer reference semantics)", () => {
  it("ignores a non-message event", () => {
    expect(
      decideRelay({ type: "m.room.member", content: { membership: "join" } }),
    ).toBe("ignore_non_message");
    expect(
      decideRelay({ type: PORTAL_STATE_EVENT_TYPE, content: { platform: "WeCom" } }),
    ).toBe("ignore_non_message");
  });

  it("ignores an unsupported msgtype", () => {
    expect(
      decideRelay({ type: "m.room.message", content: { msgtype: "m.emote", body: "x" } }),
    ).toBe("ignore_msgtype");
    expect(
      decideRelay({ type: "m.room.message", content: { body: "no msgtype" } }),
    ).toBe("ignore_msgtype");
  });

  it("ignores an empty m.text body but relays media with an empty caption", () => {
    expect(
      decideRelay({ type: "m.room.message", content: { msgtype: "m.text", body: "   " } }),
    ).toBe("ignore_empty");
    expect(
      decideRelay({
        type: "m.room.message",
        content: { msgtype: "m.image", body: "", url: "mxc://localhost/x" },
      }),
    ).toBe("relay");
  });

  it("checks the backfill marker before the msgtype/notice rules", () => {
    // A backfilled m.notice is still ignore_backfill (the marker wins), proving order.
    expect(
      decideRelay({
        type: "m.room.message",
        content: { msgtype: "m.notice", body: "x", [BACKFILL_MARKER]: true },
      }),
    ).toBe("ignore_backfill");
  });

  it("relays a fresh human m.text", () => {
    expect(
      decideRelay(
        { type: "m.room.message", origin_server_ts: 2000, content: { msgtype: "m.text", body: "hi" } },
        { botJoinedAt: 1000 },
      ),
    ).toBe("relay");
  });
});

describe("interpretPortalState (PORTAL-STATE-* hint)", () => {
  it("returns the neutral default for a non-object content", () => {
    expect(interpretPortalState(undefined)).toEqual(NEUTRAL_PORTAL_HINT);
    expect(interpretPortalState("nope")).toEqual(NEUTRAL_PORTAL_HINT);
    expect(NEUTRAL_PORTAL_HINT.authoritative).toBe(false);
  });

  it("is never authoritative even for a fully-populated hint", () => {
    const hint = interpretPortalState({
      platform: "DingTalk",
      remote_conversation_id: "c9",
      is_group: true,
    });
    expect(hint.authoritative).toBe(false);
    expect(hint).toEqual({
      platform: "DingTalk",
      remoteConversationId: "c9",
      isGroup: true,
      authoritative: false,
    });
  });
});
