import { describe, it, expect } from "vitest";
import {
  buildPortalCreationRequest,
  buildPortalStateContent,
  buildPowerLevels,
  buildRoomName,
  buildGhostProvisioning,
  commitPortal,
  commitGhost,
  DEFAULT_PORTAL_CONFIG,
  NEUTRAL_ROOM_NAME,
} from "../src/provisioning.js";
import { MemoryMappingStore } from "../src/memory-store.js";
import { ghostMxid } from "../src/ids.js";
import type { PortalConfig, PortalParams } from "../src/provisioning.js";

const params: PortalParams = {
  platform: "dingtalk",
  remoteConversationId: "cidXYZ",
  conversationName: "Team Chat",
  isGroup: true,
};

function cfg(over: Partial<PortalConfig> = {}): PortalConfig {
  return {
    ...DEFAULT_PORTAL_CONFIG,
    homeserver: "example.com",
    bridgeVersion: "1.2.3",
    asBotMxid: "@matrix-china-dingtalk:example.com",
    autoInviteUsers: { "@dsh-movie-bot:example.com": 50, "@alice:example.com": 50 },
    ...over,
  };
}

describe("buildPowerLevels (E.2)", () => {
  it("AS bot 100, invite map applied, fixed defaults", () => {
    const pl = buildPowerLevels(cfg());
    expect(pl.ban).toBe(50);
    expect(pl.events_default).toBe(0);
    expect(pl.state_default).toBe(50);
    expect(pl.users_default).toBe(0);
    expect(pl.users["@matrix-china-dingtalk:example.com"]).toBe(100);
    expect(pl.users["@dsh-movie-bot:example.com"]).toBe(50);
    expect(pl.users["@alice:example.com"]).toBe(50);
  });
});

describe("buildPortalStateContent (PORTAL-STATE-*)", () => {
  it("carries platform label + correlation fields", () => {
    expect(buildPortalStateContent(params, cfg())).toEqual({
      platform: "dingtalk",
      remote_conversation_id: "cidXYZ",
      is_group: true,
      bridge_version: "1.2.3",
    });
  });

  it("PORTAL-STATE-2: platform is null under neutral_room_names", () => {
    const c = buildPortalStateContent(params, cfg({ neutralRoomNames: true }));
    expect(c.platform).toBeNull();
  });
});

describe("buildRoomName / topic", () => {
  it("sanitizes the remote conversation name (SANITIZE-*)", () => {
    const name = buildRoomName(
      { ...params, conversationName: "Evil\u202eName\u0007  here" },
      cfg(),
    );
    expect(name).toBe("DingTalk \u00b7 EvilName here");
    expect(name).not.toContain("\u202e");
  });

  it("empty name falls back to the remote conversation id (SANITIZE-7)", () => {
    expect(buildRoomName({ ...params, conversationName: "   " }, cfg())).toBe(
      "DingTalk \u00b7 cidXYZ",
    );
  });

  it("neutral mode uses the fixed neutral room name", () => {
    expect(buildRoomName(params, cfg({ neutralRoomNames: true }))).toBe(NEUTRAL_ROOM_NAME);
  });
});

describe("buildPortalCreationRequest (E.2 fixed state)", () => {
  it("preset private_chat, invite-only, shared history, no guests, no encryption", () => {
    const req = buildPortalCreationRequest(params, cfg());
    expect(req.preset).toBe("private_chat");
    expect(req.visibility).toBe("private");
    expect(req.invite).toEqual(["@dsh-movie-bot:example.com", "@alice:example.com"]);
    const types = req.initial_state.map((e) => e.type);
    expect(types).toContain("m.room.history_visibility");
    expect(types).toContain("m.room.join_rules");
    expect(types).toContain("m.room.guest_access");
    expect(types).toContain("im.matrix_china.portal");
    expect(types).not.toContain("m.room.encryption");
    const hv = req.initial_state.find((e) => e.type === "m.room.history_visibility")!;
    expect((hv.content as any).history_visibility).toBe("shared");
    const jr = req.initial_state.find((e) => e.type === "m.room.join_rules")!;
    expect((jr.content as any).join_rule).toBe("invite");
  });

  it("emit_portal_state:false omits the portal marker", () => {
    const req = buildPortalCreationRequest(params, cfg({ emitPortalState: false }));
    expect(req.initial_state.map((e) => e.type)).not.toContain("im.matrix_china.portal");
  });
});

describe("buildGhostProvisioning (ID-1)", () => {
  it("mxid matches ghostMxid and register body is application_service", () => {
    const g = buildGhostProvisioning("dingtalk", "user/01", "example.com", {
      displayName: "Alice",
    });
    expect(g.mxid).toBe(ghostMxid("dingtalk", "user/01", "example.com"));
    expect(g.register.type).toBe("m.login.application_service");
    expect(g.register.username).toBe(g.localpart);
    expect(g.displayName).toBe("Alice");
    expect(g.avatarUrl).toBeNull();
  });

  it("SANITIZE-7: empty display name falls back to the localpart", () => {
    const g = buildGhostProvisioning("wecom", "u9", "example.com", { displayName: "" });
    expect(g.displayName).toBe(g.localpart);
  });
});

describe("commitPortal (ID-2 first-writer-wins)", () => {
  it("first writer creates; a racer converges on the winner's room", () => {
    const store = new MemoryMappingStore();
    const a = commitPortal(store, {
      platform: "dingtalk",
      remoteConversationId: "cid",
      matrixRoomId: "!A:example.com",
      createdAt: 1,
    });
    expect(a.created).toBe(true);
    expect(a.row.matrixRoomId).toBe("!A:example.com");

    const b = commitPortal(store, {
      platform: "dingtalk",
      remoteConversationId: "cid",
      matrixRoomId: "!B:example.com",
      createdAt: 2,
    });
    expect(b.created).toBe(false);
    expect(b.row.matrixRoomId).toBe("!A:example.com");
    expect(store.portalCount()).toBe(1);
    store.close();
  });
});

describe("commitGhost (ID-1 stable matrix_user_id)", () => {
  it("reports created once, keeps first mxid, refreshes profile", () => {
    const store = new MemoryMappingStore();
    const first = commitGhost(store, {
      platform: "wecom",
      remoteUserId: "u1",
      matrixUserId: "@wc_u1:example.com",
      displayName: "Old",
      nowMs: 10,
    });
    expect(first.created).toBe(true);

    const second = commitGhost(store, {
      platform: "wecom",
      remoteUserId: "u1",
      matrixUserId: "@wc_u1_DIFFERENT:example.com",
      displayName: "New",
      avatarUrl: "mxc://x/y",
      nowMs: 20,
    });
    expect(second.created).toBe(false);
    expect(second.row.matrixUserId).toBe("@wc_u1:example.com");
    expect(second.row.displayName).toBe("New");
    expect(second.row.avatarUrl).toBe("mxc://x/y");
    store.close();
  });
});
