import { describe, it, expect } from "vitest";
import { ghostMxid, ghostLocalpart, portalAlias } from "../src/ids.js";
import { sanitizeRemoteString } from "../src/sanitize.js";
import { compareConversationOrder } from "../src/timestamps.js";

describe("core unit", () => {
  it("ghost MXID is deterministic + namespaced (ID-1)", () => {
    const a = ghostMxid("dingtalk", "user:123", "example.org");
    expect(a).toBe(ghostMxid("dingtalk", "user:123", "example.org"));
    expect(a.startsWith("@dt_")).toBe(true);
    expect(ghostLocalpart("dingtalk", "user:123")).toBe("dt_user_123");
  });

  it("portal alias deterministic (ID-2)", () => {
    expect(portalAlias("wecom", "corp-chat-1", "example.org")).toBe(
      "#wc_corp-chat-1:example.org",
    );
  });

  it("prefix-spoofing guard neutralizes delimiter (SANITIZE-6)", () => {
    expect(
      sanitizeRemoteString("[evil]: pwn", {
        maxLength: 100,
        guardPrefix: true,
        htmlEscape: false,
        emptyFallback: "?",
      }),
    ).toBe("evil: pwn");
  });

  it("per-conversation ordering (TS-5)", () => {
    const list = [
      { timestamp: 200, remoteMessageId: "b" },
      { timestamp: 100, remoteMessageId: "z" },
      { timestamp: 200, remoteMessageId: "a" },
    ];
    list.sort(compareConversationOrder);
    expect(list.map((x) => x.remoteMessageId)).toEqual(["z", "a", "b"]);
  });
});
