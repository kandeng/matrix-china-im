import { describe, expect, it } from "vitest";
import { PORTAL_STATE_EVENT_TYPE } from "@matrix-china-im/core";
import { HubRelay } from "../src/relay.js";
import { MemoryRelayStore } from "../src/store/memory-store.js";
import { RELAY, type MatrixEvent } from "../src/types.js";
import type { RelayConfig } from "../src/config.js";
import { MatrixClientError } from "../src/matrix-client.js";
import type { OutboundRow } from "../src/store/relay-store.js";
import { FakeMatrixClient, makeConfig, silentLogger, textEvent } from "./helpers.js";

const NOW = 1_700_000_000_000;
const HUB = "!hub:example";
const WECHAT_PORTAL = "!wechat:example";

function makeRelay(overrides: Partial<RelayConfig> = {}) {
  const config = makeConfig(overrides);
  const store = new MemoryRelayStore();
  const client = new FakeMatrixClient();
  const relay = new HubRelay({
    config,
    store,
    client,
    logger: silentLogger(),
    now: () => NOW,
    rng: () => 0.5,
  });
  return { config, store, client, relay };
}

function seedHubMap(store: MemoryRelayStore) {
  store.putHubMap({
    portalEventId: "$p0",
    hubEventId: "$hubMirrored",
    portalRoomId: WECHAT_PORTAL,
    hubRoomId: HUB,
    platform: "wechat_personal",
    remoteConversationId: null,
    createdAt: NOW,
  });
}

describe("HubRelay.handleEvent — dedup", () => {
  it("processes a given event id only once", async () => {
    const { client, relay, store } = makeRelay();
    client.members[WECHAT_PORTAL] = [{ mxid: "@alice:wechat.example", displayName: "Alice" }];
    const ev = textEvent({ event_id: "$dup", sender: "@alice:wechat.example" });

    await relay.handleEvent(WECHAT_PORTAL, ev);
    await relay.handleEvent(WECHAT_PORTAL, ev);

    expect(store.hasSeen("$dup")).toBe(true);
    expect(client.sent.filter((s) => s.roomId === HUB)).toHaveLength(1);
  });
});

describe("HubRelay — portal to hub merge", () => {
  it("forwards a text message with single-layer attribution and records the bijection", async () => {
    const { client, relay, store } = makeRelay();
    client.members[WECHAT_PORTAL] = [{ mxid: "@alice:wechat.example", displayName: "Alice" }];
    const ev = textEvent({
      event_id: "$in1",
      sender: "@alice:wechat.example",
      content: { msgtype: "m.text", body: "hi team" },
    });

    await relay.handleEvent(WECHAT_PORTAL, ev);

    const fwd = client.sent.find((s) => s.roomId === HUB);
    expect(fwd).toBeDefined();
    expect(fwd?.content).toMatchObject({ msgtype: "m.text", body: "WeChat / Alice: hi team" });
    const mapped = store.getHubMapByPortalEvent("$in1");
    expect(mapped).not.toBeNull();
    expect(mapped?.portalRoomId).toBe(WECHAT_PORTAL);
    expect(store.getHubMapByHubEvent(mapped!.hubEventId)?.portalEventId).toBe("$in1");
    expect(relay.getMetrics().forwarded).toBe(1);
  });

  it("suppresses media (MVP text-only)", async () => {
    const { client, relay } = makeRelay();
    const ev = textEvent({
      event_id: "$img",
      content: { msgtype: "m.image", body: "", url: "mxc://x" },
    });

    await relay.handleEvent(WECHAT_PORTAL, ev);

    expect(client.sent.filter((s) => s.roomId === HUB)).toHaveLength(0);
    expect(relay.getMetrics().inboundIgnored).toBe(1);
  });

  it("suppresses an echo of its own gated portal send (Part G step 3)", async () => {
    const { client, relay, store } = makeRelay();
    const row: OutboundRow = {
      hubEventId: "$hubAnswer",
      portalRoomId: WECHAT_PORTAL,
      platform: "wechat_personal",
      originalHubSender: "@human:example",
      originalHubEventId: "$hubAnswer",
      correlationId: "corr-1",
      outboundRemoteMessageId: null,
      portalEventId: "$echoed",
      state: "posted_to_portal",
      attempts: 1,
      nextAttemptAt: NOW,
      createdAt: NOW,
    };
    store.enqueueOutbound(row);
    const ev = textEvent({ event_id: "$echoed", sender: "@relay-bot:example" });

    await relay.handleEvent(WECHAT_PORTAL, ev);

    expect(client.sent.filter((s) => s.roomId === HUB)).toHaveLength(0);
    expect(store.getOutbound("$hubAnswer")?.state).toBe("echo_suppressed");
    expect(relay.getMetrics().echoSuppressed).toBe(1);
  });
});

describe("HubRelay — hub to portal routing (M2 gate)", () => {
  it("does NOT send to a portal when outbound is gated (default)", async () => {
    const { client, relay, store } = makeRelay({ outboundEnabled: false });
    seedHubMap(store);
    const ev = textEvent({
      event_id: "$answer",
      sender: "@human:example",
      room_id: HUB,
      content: {
        msgtype: "m.text",
        body: "reply text",
        "m.relates_to": { "m.in_reply_to": { event_id: "$hubMirrored" } },
      },
    });

    await relay.handleEvent(HUB, ev);

    expect(client.sent.filter((s) => s.roomId === WECHAT_PORTAL)).toHaveLength(0);
    expect(relay.getMetrics().gated).toBe(1);
  });

  it("sends to the resolved portal with m.in_reply_to when outbound is enabled", async () => {
    const { client, relay, store } = makeRelay({ outboundEnabled: true });
    seedHubMap(store);
    const ev = textEvent({
      event_id: "$answer2",
      sender: "@human:example",
      room_id: HUB,
      content: {
        msgtype: "m.text",
        body: "reply text",
        "m.relates_to": { "m.in_reply_to": { event_id: "$hubMirrored" } },
      },
    });

    await relay.handleEvent(HUB, ev);

    const sent = client.sent.find((s) => s.roomId === WECHAT_PORTAL);
    expect(sent).toBeDefined();
    expect(sent?.content).toMatchObject({ msgtype: "m.text", body: "reply text" });
    expect(sent?.content["m.relates_to"]).toEqual({ "m.in_reply_to": { event_id: "$p0" } });
    const row = store.getOutbound("$answer2");
    expect(row?.state).toBe("posted_to_portal");
    expect(row?.portalEventId).not.toBeNull();
    expect(relay.getMetrics().outboundSent).toBe(1);
  });

  it("posts a visible notice for an unroutable hub message", async () => {
    const { client, relay } = makeRelay({ outboundEnabled: true });
    const ev = textEvent({ event_id: "$loose", sender: "@human:example", room_id: HUB });

    await relay.handleEvent(HUB, ev);

    const notice = client.sent.find((s) => s.roomId === HUB && s.content.msgtype === "m.notice");
    expect(notice).toBeDefined();
    expect(String(notice?.content.body)).toContain("couldn't route");
    expect(relay.getMetrics().rejected).toBe(1);
  });

  it("ignores a hub sender not on the allow-list (Part U) with no notice", async () => {
    const { client, relay } = makeRelay({
      outboundEnabled: true,
      allowedHubSenders: ["@trusted:example"],
    });
    const ev = textEvent({ event_id: "$stranger", sender: "@human:example", room_id: HUB });

    await relay.handleEvent(HUB, ev);

    expect(client.sent).toHaveLength(0);
    expect(relay.getMetrics().outboundIgnored).toBe(1);
  });

  it("retries a Matrix-API failure via the outbound state machine", async () => {
    const { client, relay, store } = makeRelay({ outboundEnabled: true });
    seedHubMap(store);
    client.sendHook = async () => {
      throw new MatrixClientError("429", 429, true);
    };
    const ev: MatrixEvent = textEvent({
      event_id: "$answer3",
      sender: "@human:example",
      room_id: HUB,
      content: {
        msgtype: "m.text",
        body: "reply text",
        "m.relates_to": { "m.in_reply_to": { event_id: "$hubMirrored" } },
      },
    });

    await relay.handleEvent(HUB, ev);

    const row = store.getOutbound("$answer3");
    expect(row?.state).toBe("failed_retriable");
    expect(row?.attempts).toBe(1);
    expect(relay.getMetrics().outboundFailed).toBe(1);
  });
});

describe("HubRelay.adopt — fail-closed startup (Part T)", () => {
  it("refuses to start on a token identity mismatch", async () => {
    const { client, relay } = makeRelay();
    client.whoamiUser = "@someone-else:example";
    client.joinedRooms = [HUB, WECHAT_PORTAL, "!dingtalk:example"];
    await expect(relay.adopt()).rejects.toThrow(/identity mismatch/);
  });

  it("refuses to start when not joined to the hub", async () => {
    const { client, relay } = makeRelay();
    client.joinedRooms = [WECHAT_PORTAL, "!dingtalk:example"];
    await expect(relay.adopt()).rejects.toThrow(/not a member of the hub/);
  });

  it("refuses to start on a portal platform-hint mismatch", async () => {
    const { client, relay } = makeRelay();
    client.joinedRooms = [HUB, WECHAT_PORTAL, "!dingtalk:example"];
    client.setState(WECHAT_PORTAL, PORTAL_STATE_EVENT_TYPE, "", { platform: "wecom" });
    await expect(relay.adopt()).rejects.toThrow(/hint platform/);
  });

  it("stamps hub state once and is idempotent on a second adopt", async () => {
    const { client, relay, store } = makeRelay();
    client.joinedRooms = [HUB, WECHAT_PORTAL, "!dingtalk:example"];

    await relay.adopt();
    const firstState = store.getHubState(HUB);
    expect(firstState).not.toBeNull();
    const stamps = client.sent.filter((s) => s.type === RELAY.hubStateEventType);
    expect(stamps).toHaveLength(1);

    await relay.adopt();
    expect(client.sent.filter((s) => s.type === RELAY.hubStateEventType)).toHaveLength(1);
    // Portal groupings recorded.
    expect(store.listHubPortals(HUB).map((p) => p.portalRoomId).sort()).toEqual(
      ["!dingtalk:example", "!wechat:example"],
    );
  });
});
