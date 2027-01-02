import { describe, expect, it } from "vitest";
import {
  extractInReplyToEventId,
  normalizeInbound,
  PLATFORM_LABEL,
  renderAttribution,
  type InboundContext,
} from "../src/normalize.js";
import type { MatrixEvent } from "../src/types.js";

function msg(overrides: Partial<MatrixEvent> = {}): MatrixEvent {
  return {
    type: "m.room.message",
    event_id: "$portal1",
    sender: "@alice:wechat.example",
    origin_server_ts: 1_700_000_000_000,
    content: { msgtype: "m.text", body: "Hello hub" },
    ...overrides,
  };
}

function ctx(overrides: Partial<InboundContext> = {}): InboundContext {
  return {
    portalRoomId: "!portal:example",
    platform: "wechat_personal",
    hubRoomId: "!hub:example",
    remoteConversationId: "conv-1",
    members: [{ mxid: "@alice:wechat.example", displayName: "Alice" }],
    ...overrides,
  };
}

describe("renderAttribution", () => {
  it("substitutes platform label and name", () => {
    expect(renderAttribution("{platform} / {name}", "wecom", "Bob")).toBe("WeCom / Bob");
    expect(PLATFORM_LABEL.dingtalk).toBe("DingTalk");
  });
});

describe("extractInReplyToEventId", () => {
  it("reads a well-formed m.in_reply_to", () => {
    expect(
      extractInReplyToEventId({
        "m.relates_to": { "m.in_reply_to": { event_id: "$x" } },
      }),
    ).toBe("$x");
  });
  it("returns null when absent or malformed", () => {
    expect(extractInReplyToEventId({})).toBeNull();
    expect(extractInReplyToEventId({ "m.relates_to": {} })).toBeNull();
    expect(extractInReplyToEventId({ "m.relates_to": "nope" })).toBeNull();
    expect(
      extractInReplyToEventId({ "m.relates_to": { "m.in_reply_to": { event_id: "" } } }),
    ).toBeNull();
  });
});

describe("normalizeInbound", () => {
  it("relays a plain text message with single-layer attribution", () => {
    const out = normalizeInbound(msg(), ctx());
    expect(out.kind).toBe("relay");
    if (out.kind !== "relay") return;
    expect(out.senderDisplayName).toBe("Alice");
    expect(out.attribution).toBe("WeChat / Alice");
    expect(out.attributedBody).toBe("WeChat / Alice: Hello hub");
    expect(out.replyToHubEventId).toBeNull();
    expect(out.relatesTo).toBeNull();
    expect(out.remoteConversationId).toBe("conv-1");
  });

  it("suppresses media (MVP text-only) with mediaSuppressed flag", () => {
    const out = normalizeInbound(
      msg({ content: { msgtype: "m.image", body: "", url: "mxc://x" } }),
      ctx(),
    );
    expect(out.kind).toBe("ignore");
    if (out.kind !== "ignore") return;
    expect(out.reason).toBe("media_disabled");
    expect(out.mediaSuppressed).toBe(true);
  });

  it("propagates core ignore verdicts (notice / backfill / stale)", () => {
    expect(
      normalizeInbound(msg({ content: { msgtype: "m.notice", body: "n" } }), ctx()).kind,
    ).toBe("ignore");
    const stale = normalizeInbound(
      msg({ origin_server_ts: 1_000 }),
      ctx({ botJoinedAt: 2_000 }),
    );
    expect(stale.kind).toBe("ignore");
    if (stale.kind === "ignore") expect(stale.reason).toBe("ignore_stale");
  });

  it("rewrites a resolvable reply to the hub event id", () => {
    const event = msg({
      content: {
        msgtype: "m.text",
        body: "yes",
        "m.relates_to": { "m.in_reply_to": { event_id: "$portal0" } },
      },
    });
    const out = normalizeInbound(event, ctx(), {
      resolvePortalEventToHub: (id) => (id === "$portal0" ? "$hub0" : null),
    });
    expect(out.kind).toBe("relay");
    if (out.kind !== "relay") return;
    expect(out.replyToHubEventId).toBe("$hub0");
    expect(out.relatesTo).toEqual({ "m.in_reply_to": { event_id: "$hub0" } });
    expect(out.hubBody).toBe("yes");
  });

  it("drops an unresolvable reply and prepends the fallback line", () => {
    const event = msg({
      content: {
        msgtype: "m.text",
        body: "orphan reply",
        "m.relates_to": { "m.in_reply_to": { event_id: "$gone" } },
      },
    });
    const out = normalizeInbound(event, ctx(), {
      resolvePortalEventToHub: () => null,
    });
    expect(out.kind).toBe("relay");
    if (out.kind !== "relay") return;
    expect(out.replyToHubEventId).toBeNull();
    expect(out.relatesTo).toBeNull();
    expect(out.hubBody).toContain("(replying to an unmirrored message)");
    expect(out.hubBody.endsWith("orphan reply")).toBe(true);
  });

  it("falls back to the MXID localpart when no display name resolves", () => {
    const out = normalizeInbound(msg({ sender: "@carol:example" }), ctx({ members: [] }));
    if (out.kind !== "relay") return expect.unreachable();
    expect(out.senderDisplayName).toBe("carol");
  });
});
