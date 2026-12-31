import { describe, it, expect } from "vitest";
import {
  parseControlCommand,
  handleControlCommand,
  renderStatusNotice,
  authorizeControlCommand,
  commandTier,
  renderUnauthorizedNotice,
  DEFAULT_CONTROL_ROOM_AUTHZ,
} from "../src/control-room.js";
import { computeHealth } from "../src/health.js";
import type {
  ControlRoomDeps,
  ControlRoomAuthz,
  ControlCommandContext,
} from "../src/control-room.js";

const CONTROL_ROOM = "!control:localhost";
const OP = "@op:localhost";

const AUTHZ: ControlRoomAuthz = {
  controlRoomIds: [CONTROL_ROOM],
  admins: [OP],
  minPlWrite: 50,
  minPlDestructive: 100,
};

const CTX: ControlCommandContext = { roomId: CONTROL_ROOM, sender: OP, senderPl: 100 };

describe("parseControlCommand", () => {
  it("returns null for non-commands", () => {
    expect(parseControlCommand("hello world")).toBeNull();
    expect(parseControlCommand("")).toBeNull();
    expect(parseControlCommand("!")).toBeNull();
  });

  it("parses verb commands with args", () => {
    expect(parseControlCommand("!status")).toEqual({
      name: "status",
      args: [],
      raw: "!status",
    });
    expect(parseControlCommand("  !retry-failed  ")).toEqual({
      name: "retry-failed",
      args: [],
      raw: "!retry-failed",
    });
    expect(parseControlCommand("!list-portals")).toMatchObject({ name: "list-portals" });
  });

  it("parses the platform-login form !<platform> login", () => {
    expect(parseControlCommand("!wechat login")).toEqual({
      name: "login",
      args: ["wechat"],
      raw: "!wechat login",
    });
    expect(parseControlCommand("!dingtalk login")).toMatchObject({
      name: "login",
      args: ["dingtalk"],
    });
  });

  it("rejects unknown verbs and bad login platforms", () => {
    expect(parseControlCommand("!frobnicate")).toBeNull();
    expect(parseControlCommand("!slack login")).toBeNull();
  });
});

describe("handleControlCommand", () => {
  const deps: ControlRoomDeps = {
    authz: AUTHZ,
    getHealth: () =>
      computeHealth({
        synapse: true,
        ffmpeg: true,
        nowMs: 1000,
        stallThresholdMs: 30000,
        adapters: { dingtalk: { connected: true, accounts: 1, lastEventAt: 1000 } },
      }),
    listPortals: () => [
      {
        platform: "dingtalk",
        remoteConversationId: "cidXYZ",
        matrixRoomId: "!room:example.com",
        createdAt: 1,
      },
    ],
    retryFailed: () => 2,
  };

  it("returns null for non-commands", () => {
    expect(handleControlCommand("hi", CTX, deps)).toBeNull();
  });

  it("all feedback is m.notice (NOTICE-1)", () => {
    for (const body of ["!status", "!list-portals", "!retry-failed", "!wechat login", "!help"]) {
      const out = handleControlCommand(body, CTX, deps);
      expect(out).not.toBeNull();
      expect(out!.msgtype).toBe("m.notice");
      expect(out!.body.length).toBeGreaterThan(0);
    }
  });

  it("!status renders overall + per-adapter lines", () => {
    const out = renderStatusNotice(deps.getHealth());
    expect(out.body).toContain("status: ok (http 200)");
    expect(out.body).toContain("synapse: true");
    expect(out.body).toContain("dingtalk:");
  });

  it("!retry-failed reports the re-queued count", () => {
    expect(handleControlCommand("!retry-failed", CTX, deps)!.body).toContain("2");
  });

  it("!list-portals lists mapped rooms", () => {
    const body = handleControlCommand("!list-portals", CTX, deps)!.body;
    expect(body).toContain("cidXYZ");
    expect(body).toContain("!room:example.com");
  });

  it("uses the injected login handler when present", () => {
    const withLogin: ControlRoomDeps = {
      ...deps,
      login: (platform) => ({ msgtype: "m.notice", body: `custom-login:${platform}` }),
    };
    expect(handleControlCommand("!wecom login", CTX, withLogin)!.body).toBe("custom-login:wecom");
  });
});

describe("commandTier", () => {
  it("classifies the M6 command set as read/write (no destructive built)", () => {
    expect(commandTier(parseControlCommand("!status")!)).toBe("read");
    expect(commandTier(parseControlCommand("!list-portals")!)).toBe("read");
    expect(commandTier(parseControlCommand("!help")!)).toBe("read");
    expect(commandTier(parseControlCommand("!retry-failed")!)).toBe("write");
    expect(commandTier(parseControlCommand("!wechat login")!)).toBe("write");
  });
});

describe("authorizeControlCommand (I.11 two-layer)", () => {
  const cmd = parseControlCommand("!retry-failed")!;

  it("allows an allowlisted operator at PL >= minPlWrite in a control room", () => {
    expect(authorizeControlCommand(CTX, cmd, AUTHZ)).toEqual({ allow: true });
  });

  it("denies a command outside control_room_ids", () => {
    const portal = { roomId: "!portal:localhost", sender: OP, senderPl: 100 };
    expect(authorizeControlCommand(portal, cmd, AUTHZ)).toEqual({
      allow: false,
      reason: "not_control_room",
    });
  });

  it("denies an insufficient power level (layer 1)", () => {
    const lowPl = { roomId: CONTROL_ROOM, sender: OP, senderPl: 49 };
    expect(authorizeControlCommand(lowPl, cmd, AUTHZ)).toEqual({
      allow: false,
      reason: "insufficient_pl",
    });
  });

  it("denies a high-PL sender NOT on the allowlist (layer 2 — planted user)", () => {
    const planted = { roomId: CONTROL_ROOM, sender: "@evil:localhost", senderPl: 100 };
    expect(authorizeControlCommand(planted, cmd, AUTHZ)).toEqual({
      allow: false,
      reason: "not_allowlisted",
    });
  });

  it("fail-closed by default (no control rooms, no admins)", () => {
    expect(authorizeControlCommand(CTX, cmd, DEFAULT_CONTROL_ROOM_AUTHZ)).toEqual({
      allow: false,
      reason: "not_control_room",
    });
  });

  it("handleControlCommand rejects unauthorized attempts + fires onUnauthorized", () => {
    const seen: Array<{ sender: string; reason: string }> = [];
    const deps: ControlRoomDeps = {
      authz: AUTHZ,
      getHealth: () => computeHealth({ synapse: true, nowMs: 1, stallThresholdMs: 1, adapters: {} }),
      listPortals: () => [],
      retryFailed: () => 99,
      onUnauthorized: (ctx, _cmd, reason) => seen.push({ sender: ctx.sender, reason }),
    };
    const out = handleControlCommand("!retry-failed", { roomId: CONTROL_ROOM, sender: "@evil:localhost", senderPl: 100 }, deps);
    expect(out!.msgtype).toBe("m.notice");
    expect(out!.body).toContain("Unauthorized control command rejected");
    // The refused command's real effect must NOT run.
    expect(out!.body).not.toContain("99");
    expect(seen).toEqual([{ sender: "@evil:localhost", reason: "not_allowlisted" }]);
  });

  it("renderUnauthorizedNotice echoes only the verb, never args", () => {
    const notice = renderUnauthorizedNotice(parseControlCommand("!wechat login")!, "insufficient_pl");
    expect(notice.body).toContain("!login");
    expect(notice.body).toContain("insufficient power level");
  });
});
