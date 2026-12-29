import { describe, it, expect } from "vitest";
import {
  parseControlCommand,
  handleControlCommand,
  renderStatusNotice,
} from "../src/control-room.js";
import { computeHealth } from "../src/health.js";
import type { ControlRoomDeps } from "../src/control-room.js";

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
    expect(handleControlCommand("hi", deps)).toBeNull();
  });

  it("all feedback is m.notice (NOTICE-1)", () => {
    for (const body of ["!status", "!list-portals", "!retry-failed", "!wechat login", "!help"]) {
      const out = handleControlCommand(body, deps);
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
    expect(handleControlCommand("!retry-failed", deps)!.body).toContain("2");
  });

  it("!list-portals lists mapped rooms", () => {
    const body = handleControlCommand("!list-portals", deps)!.body;
    expect(body).toContain("cidXYZ");
    expect(body).toContain("!room:example.com");
  });
});
