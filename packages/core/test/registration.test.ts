import { describe, it, expect } from "vitest";
import {
  generateRegistration,
  serializeRegistration,
  ghostNamespaceRegex,
  senderLocalpart,
  asBotMxid,
  namespacesAreDisjoint,
} from "../src/registration.js";
import { ghostMxid } from "../src/ids.js";
import type { Platform } from "../src/types.js";

const ALL: Platform[] = ["wechat_personal", "wecom", "dingtalk"];

describe("generateRegistration", () => {
  it("emits the fixed sender_localpart + id per platform", () => {
    const reg = generateRegistration({
      platform: "wechat_personal",
      url: "http://127.0.0.1:9001",
      asToken: "as",
      hsToken: "hs",
    });
    expect(reg.id).toBe("matrix-china-wechat");
    expect(reg.sender_localpart).toBe("matrix-china-wechat");
    expect(reg.url).toBe("http://127.0.0.1:9001");
    expect(reg.rate_limited).toBe(false);
    expect(senderLocalpart("dingtalk")).toBe("matrix-china-dingtalk");
    expect(asBotMxid("wecom", "example.com")).toBe("@matrix-china-wecom:example.com");
  });

  it("uses injected tokens, and mints 64-hex random tokens when omitted", () => {
    const injected = generateRegistration({
      platform: "wecom",
      url: "http://x",
      asToken: "A",
      hsToken: "B",
    });
    expect(injected.as_token).toBe("A");
    expect(injected.hs_token).toBe("B");

    const random = generateRegistration({ platform: "wecom", url: "http://x" });
    expect(random.as_token).toMatch(/^[0-9a-f]{64}$/);
    expect(random.hs_token).toMatch(/^[0-9a-f]{64}$/);
    expect(random.as_token).not.toBe(random.hs_token);
  });

  it("declares an exclusive users namespace and empty aliases/rooms (E.2)", () => {
    const reg = generateRegistration({ platform: "dingtalk", url: "http://x" });
    expect(reg.namespaces.users).toHaveLength(1);
    expect(reg.namespaces.users[0].exclusive).toBe(true);
    expect(reg.namespaces.aliases).toEqual([]);
    expect(reg.namespaces.rooms).toEqual([]);
  });
});

describe("ID-1 namespace ↔ ghost MXID consistency", () => {
  for (const p of ALL) {
    it(`${p}: every ghost MXID lands inside its reserved namespace`, () => {
      const regex = new RegExp(ghostNamespaceRegex(p));
      const mxid = ghostMxid(p, "some Remote/User.1", "example.com");
      expect(regex.test(mxid)).toBe(true);
    });
  }

  it("namespaces are pairwise disjoint (M.3 #1/#7)", () => {
    expect(namespacesAreDisjoint(ALL)).toBe(true);
  });
});

describe("serializeRegistration", () => {
  it("produces stable, quoted YAML with the namespace block", () => {
    const yaml = serializeRegistration(
      generateRegistration({
        platform: "wechat_personal",
        url: "http://127.0.0.1:9001",
        asToken: "as",
        hsToken: "hs",
      }),
    );
    expect(yaml).toContain("id: matrix-china-wechat");
    expect(yaml).toContain('as_token: "as"');
    expect(yaml).toContain("sender_localpart: matrix-china-wechat");
    expect(yaml).toContain("rate_limited: false");
    expect(yaml).toContain("    - exclusive: true");
    expect(yaml).toContain(`      regex: "${ghostNamespaceRegex("wechat_personal")}"`);
    expect(yaml).toContain("  aliases: []");
    expect(yaml.endsWith("\n")).toBe(true);
  });
});
