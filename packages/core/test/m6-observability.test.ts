import { describe, it, expect } from "vitest";
import { BridgeMetrics, createBridgeRegistry } from "../src/metrics.js";
import {
  buildControlRoomCreationRequest,
  DEFAULT_PORTAL_CONFIG,
  type PortalConfig,
} from "../src/provisioning.js";

function cfg(over: Partial<PortalConfig> = {}): PortalConfig {
  return {
    ...DEFAULT_PORTAL_CONFIG,
    homeserver: "localhost",
    bridgeVersion: "1.2.3",
    asBotMxid: "@matrix-china-wecom:localhost",
    ...over,
  };
}

describe("BridgeMetrics facade (I.6, M6)", () => {
  it("binds the platform label on every counter increment", () => {
    const m = new BridgeMetrics(createBridgeRegistry(), "wecom");
    m.messageIn();
    m.messageIn();
    m.messageOut();
    m.disconnect();
    m.dedupDropped();
    m.outboxRetry();
    m.mediaFailure("MEDIA-2");
    m.controlRoomUnauthorized("not_allowlisted");
    const reg = m.registry();
    expect(reg.get("matrix_china_messages_total", { platform: "wecom", direction: "in" })).toBe(2);
    expect(reg.get("matrix_china_messages_total", { platform: "wecom", direction: "out" })).toBe(1);
    expect(reg.get("matrix_china_disconnects_total", { platform: "wecom" })).toBe(1);
    expect(reg.get("matrix_china_dedup_dropped_total", { platform: "wecom" })).toBe(1);
    expect(reg.get("matrix_china_outbox_retries_total", { platform: "wecom" })).toBe(1);
    expect(reg.get("matrix_china_media_failures_total", { platform: "wecom", code: "MEDIA-2" })).toBe(1);
    expect(
      reg.get("matrix_china_control_room_unauthorized_total", {
        platform: "wecom",
        reason: "not_allowlisted",
      }),
    ).toBe(1);
  });

  it("setConnected drives the connected gauge (1/0)", () => {
    const m = new BridgeMetrics(createBridgeRegistry(), "dingtalk");
    m.setConnected(true);
    expect(m.registry().get("matrix_china_connected", { platform: "dingtalk" })).toBe(1);
    m.setConnected(false);
    expect(m.registry().get("matrix_china_connected", { platform: "dingtalk" })).toBe(0);
  });

  it("serialize() emits the Prometheus text with the bound platform", () => {
    const m = new BridgeMetrics(createBridgeRegistry(), "wecom");
    m.messageIn();
    const text = m.serialize();
    expect(text).toContain('matrix_china_messages_total{direction="in",platform="wecom"} 1');
  });

  it("tier1Line() is a compact k=v summary of the key counters/gauges", () => {
    const m = new BridgeMetrics(createBridgeRegistry(), "wecom");
    m.messageIn();
    m.messageOut();
    m.setConnected(true);
    const line = m.tier1Line();
    expect(line).toBe(
      "platform=wecom messages_in=1 messages_out=1 disconnects=0 dedup_dropped=0 outbox_retries=0 connected=1",
    );
    // Free-form-label metrics are intentionally omitted from the Tier-1 line.
    expect(line).not.toContain("media_failures");
    expect(line).not.toContain("unauthorized");
  });
});

describe("buildControlRoomCreationRequest (I.11, M6)", () => {
  const params = {
    aliasLocalpart: "matrix-china-wecom-control",
    admins: ["@op:localhost"],
    minPlWrite: 50,
  };

  it("is private + invite-only, AS bot creator at PL 100, admins raised to minPlWrite", () => {
    const req = buildControlRoomCreationRequest(params, cfg());
    expect(req.preset).toBe("private_chat");
    expect(req.visibility).toBe("private");
    expect(req.name).toBe("WeCom Control Room");
    expect(req.room_alias_name).toBe("matrix-china-wecom-control");
    expect(req.invite).toEqual(["@op:localhost"]);
    const users = req.power_level_content_override.users;
    expect(users["@matrix-china-wecom:localhost"]).toBe(100);
    expect(users["@op:localhost"]).toBe(50);
    const types = req.initial_state.map((e) => e.type);
    expect(types).toContain("m.room.join_rules");
    expect(types).toContain("m.room.guest_access");
    // A control room carries NO portal marker (it is not a bridged portal).
    expect(types).not.toContain("im.matrix_china.portal");
    const jr = req.initial_state.find((e) => e.type === "m.room.join_rules")!;
    expect((jr.content as { join_rule: string }).join_rule).toBe("invite");
  });

  it("recovers the platform label from the canonical alias; unknown alias → 'Bridge'", () => {
    expect(
      buildControlRoomCreationRequest(
        { aliasLocalpart: "matrix-china-dingtalk-control", admins: [], minPlWrite: 50 },
        cfg({ asBotMxid: "@matrix-china-dingtalk:localhost" }),
      ).name,
    ).toBe("DingTalk Control Room");
    expect(
      buildControlRoomCreationRequest(
        { aliasLocalpart: "some-custom-alias", admins: [], minPlWrite: 50 },
        cfg(),
      ).name,
    ).toBe("Bridge Control Room");
  });

  it("raises an admin to at least minPlWrite even when a higher floor is set", () => {
    const req = buildControlRoomCreationRequest(
      { aliasLocalpart: "matrix-china-wecom-control", admins: ["@op:localhost"], minPlWrite: 75 },
      cfg(),
    );
    expect(req.power_level_content_override.users["@op:localhost"]).toBe(75);
  });
});
