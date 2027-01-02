import { describe, expect, it } from "vitest";
import { routeHubEvent, UNROUTABLE_NOTICE, type RoutingDeps } from "../src/routing.js";
import type { HubMapRow } from "../src/store/relay-store.js";
import type { MatrixEvent, PortalBinding } from "../src/types.js";

const BOT = "@relay-bot:example";
const PORTALS: PortalBinding[] = [
  { portalRoomId: "!wechat:example", platform: "wechat_personal", hubRoomId: "!hub:example" },
  { portalRoomId: "!dingtalk:example", platform: "dingtalk", hubRoomId: "!hub:example" },
];

function hubMsg(overrides: Partial<MatrixEvent> = {}): MatrixEvent {
  return {
    type: "m.room.message",
    event_id: "$hub1",
    sender: "@human:example",
    origin_server_ts: 1_700_000_000_000,
    room_id: "!hub:example",
    content: { msgtype: "m.text", body: "answer" },
    ...overrides,
  };
}

function mapRow(overrides: Partial<HubMapRow> = {}): HubMapRow {
  return {
    portalEventId: "$portal0",
    hubEventId: "$hubMirrored",
    portalRoomId: "!wechat:example",
    hubRoomId: "!hub:example",
    platform: "wechat_personal",
    remoteConversationId: "conv-1",
    createdAt: 1_700_000_000_000,
    ...overrides,
  };
}

function deps(overrides: Partial<RoutingDeps> = {}): RoutingDeps {
  return {
    botMxid: BOT,
    allowedHubSenders: [],
    allowBots: false,
    defaultTarget: null,
    rejectUnroutable: true,
    portals: PORTALS,
    resolveHubEvent: () => null,
    ...overrides,
  };
}

const input = (hubEvent: MatrixEvent) => ({ hubEvent, hubRoomId: "!hub:example" });

describe("routeHubEvent — allow-list (Part U, every path)", () => {
  it("ignores the relay's own sends (self-echo)", () => {
    const d = routeHubEvent(input(hubMsg({ sender: BOT })), deps());
    expect(d).toMatchObject({ kind: "ignore", reason: "self_echo" });
  });

  it("ignores a sender not on the allow-list, even for a valid reply", () => {
    const d = routeHubEvent(
      input(
        hubMsg({
          sender: "@stranger:example",
          content: {
            msgtype: "m.text",
            body: "answer",
            "m.relates_to": { "m.in_reply_to": { event_id: "$hubMirrored" } },
          },
        }),
      ),
      deps({ allowedHubSenders: ["@human:example"], resolveHubEvent: () => mapRow() }),
    );
    expect(d).toMatchObject({ kind: "ignore", reason: "sender_not_allowed" });
  });

  it("ignores a bot sender when allowBots is false", () => {
    const d = routeHubEvent(
      input(hubMsg({ sender: "@somebot:example" })),
      deps({ isSenderBot: (m) => m === "@somebot:example" }),
    );
    expect(d).toMatchObject({ kind: "ignore", reason: "sender_is_bot" });
  });
});

describe("routeHubEvent — strict reply-to (Part H)", () => {
  it("routes to the mirrored portal when the reply resolves", () => {
    const d = routeHubEvent(
      input(
        hubMsg({
          content: {
            msgtype: "m.text",
            body: "answer",
            "m.relates_to": { "m.in_reply_to": { event_id: "$hubMirrored" } },
          },
        }),
      ),
      deps({ resolveHubEvent: (id) => (id === "$hubMirrored" ? mapRow() : null) }),
    );
    expect(d.kind).toBe("route");
    if (d.kind !== "route") return;
    expect(d.portalRoomId).toBe("!wechat:example");
    expect(d.platform).toBe("wechat_personal");
    expect(d.via).toBe("reply");
    expect(d.replyToPortalEventId).toBe("$portal0");
  });

  it("rejects with a visible notice when the reply reference was never mirrored", () => {
    const d = routeHubEvent(
      input(
        hubMsg({
          content: {
            msgtype: "m.text",
            body: "answer",
            "m.relates_to": { "m.in_reply_to": { event_id: "$unknown" } },
          },
        }),
      ),
      deps({ resolveHubEvent: () => null }),
    );
    expect(d.kind).toBe("reject");
    if (d.kind !== "reject") return;
    expect(d.reason).toBe("reply_reference_not_mirrored");
    expect(d.notice).toBe(UNROUTABLE_NOTICE);
    expect(d.notice).toContain("successfully mirrored");
  });

  it("rejects a message with no reply relation at all", () => {
    const d = routeHubEvent(input(hubMsg()), deps());
    expect(d).toMatchObject({ kind: "reject", reason: "no_reply_relation" });
  });

  it("ignores instead of rejecting when rejectUnroutable is false", () => {
    const d = routeHubEvent(input(hubMsg()), deps({ rejectUnroutable: false }));
    expect(d).toMatchObject({ kind: "ignore", reason: "no_reply_relation" });
  });
});

describe("routeHubEvent — default target fallback (opt-in)", () => {
  it("routes to a valid default target when the reply does not resolve", () => {
    const d = routeHubEvent(
      input(hubMsg()),
      deps({ defaultTarget: "!dingtalk:example", rejectUnroutable: true }),
    );
    expect(d.kind).toBe("route");
    if (d.kind !== "route") return;
    expect(d.via).toBe("default_target");
    expect(d.portalRoomId).toBe("!dingtalk:example");
    expect(d.replyToPortalEventId).toBeNull();
  });

  it("rejects when the default target is not a configured portal", () => {
    const d = routeHubEvent(
      input(hubMsg()),
      deps({ defaultTarget: "!bogus:example" }),
    );
    expect(d).toMatchObject({ kind: "reject", reason: "no_reply_relation" });
  });
});

describe("routeHubEvent — non-text / non-message", () => {
  it("ignores non-message events (membership, reactions, edits)", () => {
    expect(
      routeHubEvent(input(hubMsg({ type: "m.room.member" })), deps()),
    ).toMatchObject({ kind: "ignore", reason: "non_message" });
  });

  it("ignores media and notices (MVP text-only)", () => {
    const d = routeHubEvent(
      input(hubMsg({ content: { msgtype: "m.image", body: "", url: "mxc://x" } })),
      deps(),
    );
    expect(d).toMatchObject({ kind: "ignore", reason: "not_text" });
  });

  it("ignores an empty text body", () => {
    const d = routeHubEvent(
      input(hubMsg({ content: { msgtype: "m.text", body: "   " } })),
      deps(),
    );
    expect(d).toMatchObject({ kind: "ignore", reason: "empty_body" });
  });
});
