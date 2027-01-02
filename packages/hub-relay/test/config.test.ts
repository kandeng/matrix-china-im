import { describe, expect, it } from "vitest";
import { buildConfig, loadConfig, validateConfig } from "../src/config.js";

/** A minimal raw config object that passes validation. */
function validRaw(overrides: Record<string, unknown> = {}) {
  return {
    homeserver_url: "https://matrix.example",
    access_token: "syt_secret",
    bot_mxid: "@relay-bot:example",
    hub_room_ids: ["!hub:example"],
    portals: [
      { portal_room_id: "!wechat:example", platform: "wechat_personal", hub_room_id: "!hub:example" },
    ],
    ...overrides,
  };
}

describe("buildConfig", () => {
  it("applies strict-MVP defaults", () => {
    const cfg = buildConfig(validRaw(), {});
    expect(cfg.routing.mode).toBe("reply_to_only");
    expect(cfg.routing.defaultTarget).toBeNull();
    expect(cfg.mediaEnabled).toBe(false);
    expect(cfg.outboundEnabled).toBe(false); // M2 gated by default
    expect(cfg.allowMultiplePortalsPerPlatform).toBe(false);
  });

  it("lets env override secrets and the outbound gate", () => {
    const cfg = buildConfig(validRaw(), {
      HUB_RELAY_ACCESS_TOKEN: "env-token",
      HUB_RELAY_OUTBOUND_ENABLED: "true",
      HUB_RELAY_HEALTH_PORT: "9100",
    });
    expect(cfg.accessToken).toBe("env-token");
    expect(cfg.outboundEnabled).toBe(true);
    expect(cfg.healthPort).toBe(9100);
  });

  it("drops malformed portal entries", () => {
    const cfg = buildConfig(
      validRaw({ portals: [{ portal_room_id: "!x:example" }, "nope"] }),
      {},
    );
    expect(cfg.portals).toHaveLength(0);
  });
});

describe("validateConfig — refuse-to-start (Part H/T)", () => {
  it("accepts a valid strict-MVP config", () => {
    expect(validateConfig(buildConfig(validRaw(), {}))).toEqual([]);
  });

  it("rejects more than one hub room", () => {
    const errs = validateConfig(buildConfig(validRaw({ hub_room_ids: ["!a:e", "!b:e"] }), {}));
    expect(errs.join("\n")).toMatch(/exactly one hub/);
  });

  it("rejects two portals from the same platform unless allowed", () => {
    const raw = validRaw({
      portals: [
        { portal_room_id: "!w1:example", platform: "wechat_personal", hub_room_id: "!hub:example" },
        { portal_room_id: "!w2:example", platform: "wechat_personal", hub_room_id: "!hub:example" },
      ],
    });
    expect(validateConfig(buildConfig(raw, {})).join("\n")).toMatch(/two portals share platform/);
    const allowed = buildConfig({ ...raw, allow_multiple_portals_per_platform: true }, {});
    expect(validateConfig(allowed).join("\n")).not.toMatch(/two portals share platform/);
  });

  it("rejects media enabled in the MVP", () => {
    const errs = validateConfig(buildConfig(validRaw({ media: { enabled: true } }), {}));
    expect(errs.join("\n")).toMatch(/media is disabled/);
  });

  it("rejects non-reply_to_only routing", () => {
    const errs = validateConfig(
      buildConfig(validRaw({ routing: { mode: "content_guess" } }), {}),
    );
    expect(errs.join("\n")).toMatch(/reply_to_only/);
  });

  it("rejects a portal bound to an unknown hub", () => {
    const errs = validateConfig(
      buildConfig(
        validRaw({
          portals: [
            { portal_room_id: "!w:e", platform: "wechat_personal", hub_room_id: "!other:e" },
          ],
        }),
        {},
      ),
    );
    expect(errs.join("\n")).toMatch(/unknown hub/);
  });

  it("rejects an invalid bot mxid and missing secrets", () => {
    const errs = validateConfig(buildConfig({ portals: [] }, {}));
    expect(errs.join("\n")).toMatch(/homeserver_url is required/);
    expect(errs.join("\n")).toMatch(/access_token is required/);
    expect(errs.join("\n")).toMatch(/bot_mxid/);
  });
});

describe("loadConfig", () => {
  it("returns ok for a valid config and errors otherwise", () => {
    expect(loadConfig(validRaw(), {}).ok).toBe(true);
    const bad = loadConfig({ portals: [] }, {});
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.errors.length).toBeGreaterThan(0);
  });
});
