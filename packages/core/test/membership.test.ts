import { describe, it, expect } from "vitest";
import {
  DEFAULT_REINVITE_CONFIG,
  DEFAULT_DSH_BOT_POWER_LEVEL,
  DEFAULT_OPERATOR_POWER_LEVEL,
  MembershipReconciler,
  loadMembershipConfigFromEnv,
  type MemberState,
  type ReinviteConfig,
} from "../src/index.js";

const BOT = "@dsh-movie-bot:localhost";
const OP = "@kan:localhost";

/// ---------------------------------------------------------------------------
/// loadMembershipConfigFromEnv — the desired roster + re-invite policy.
/// ---------------------------------------------------------------------------

describe("loadMembershipConfigFromEnv", () => {
  it("defaults to an empty roster and the Part N re-invite posture", () => {
    const cfg = loadMembershipConfigFromEnv({});
    expect(cfg.autoInviteUsers).toEqual({});
    expect(cfg.serviceAccounts).toEqual([]);
    expect(cfg.reinvite).toEqual(DEFAULT_REINVITE_CONFIG);
    expect(DEFAULT_REINVITE_CONFIG).toMatchObject({
      enabled: true,
      maxAttempts: 3,
      cooldownMs: 600_000,
    });
  });

  it("inserts DSH bots first (at the bot PL), then operators (at the operator PL)", () => {
    const cfg = loadMembershipConfigFromEnv({
      DSH_BOT_MXIDS: `${BOT}`,
      OPERATOR_MXIDS: `${OP}`,
    });
    // Roster order matters: Object.keys feeds the E.2 invite list (bot first).
    expect(Object.keys(cfg.autoInviteUsers)).toEqual([BOT, OP]);
    expect(cfg.autoInviteUsers[BOT]).toBe(DEFAULT_DSH_BOT_POWER_LEVEL);
    expect(cfg.autoInviteUsers[OP]).toBe(DEFAULT_OPERATOR_POWER_LEVEL);
    expect(cfg.serviceAccounts).toEqual([BOT]);
    expect(cfg.reinvite.serviceAccounts).toEqual([BOT]);
  });

  it("honors custom power levels and a comma-separated multi-bot roster", () => {
    const cfg = loadMembershipConfigFromEnv({
      DSH_BOT_MXIDS: `${BOT}, @other-bot:localhost`,
      OPERATOR_MXIDS: `${OP}`,
      DSH_BOT_POWER_LEVEL: "80",
      OPERATOR_POWER_LEVEL: "25",
    });
    expect(cfg.autoInviteUsers).toEqual({
      [BOT]: 80,
      "@other-bot:localhost": 80,
      [OP]: 25,
    });
    expect(cfg.serviceAccounts).toEqual([BOT, "@other-bot:localhost"]);
  });

  it("keeps an MXID listed as both bot and operator at the bot PL (still a service account)", () => {
    const cfg = loadMembershipConfigFromEnv({
      DSH_BOT_MXIDS: `${BOT}`,
      OPERATOR_MXIDS: `${BOT}`,
      DSH_BOT_POWER_LEVEL: "70",
      OPERATOR_POWER_LEVEL: "10",
    });
    expect(cfg.autoInviteUsers[BOT]).toBe(70);
    expect(cfg.serviceAccounts).toEqual([BOT]);
  });

  it("parses the reinvite_* knobs (off / custom cap / custom cooldown)", () => {
    const cfg = loadMembershipConfigFromEnv({
      REINVITE_ON_LEAVE: "off",
      REINVITE_MAX_ATTEMPTS: "5",
      REINVITE_COOLDOWN_MS: "1000",
    });
    expect(cfg.reinvite).toMatchObject({
      enabled: false,
      maxAttempts: 5,
      cooldownMs: 1000,
    });
  });

  it("ignores blank entries and malformed integers (falls back to defaults)", () => {
    const cfg = loadMembershipConfigFromEnv({
      DSH_BOT_MXIDS: " , , ",
      REINVITE_MAX_ATTEMPTS: "not-a-number",
    });
    expect(cfg.serviceAccounts).toEqual([]);
    expect(cfg.reinvite.maxAttempts).toBe(DEFAULT_REINVITE_CONFIG.maxAttempts);
  });
});

/// ---------------------------------------------------------------------------
/// MembershipReconciler.plan — G.1 step-4a decisions (pure).
/// ---------------------------------------------------------------------------

function members(...ms: Array<[string, MemberState["membership"]]>): MemberState[] {
  return ms.map(([userId, membership]) => ({ userId, membership }));
}

/** A reconciler with a controllable clock + a service-account roster. */
function makeReconciler(
  over: Partial<ReinviteConfig> = {},
  clock = { t: 0 },
): { r: MembershipReconciler; clock: { t: number } } {
  const cfg: ReinviteConfig = {
    ...DEFAULT_REINVITE_CONFIG,
    serviceAccounts: [BOT],
    ...over,
  };
  const r = new MembershipReconciler(cfg, () => clock.t);
  return { r, clock };
}

describe("MembershipReconciler.plan", () => {
  it("invites nobody when re-invite is disabled", () => {
    const { r } = makeReconciler({ enabled: false });
    const plan = r.plan("!p:localhost", [BOT, OP], []);
    expect(plan.invite).toEqual([]);
    expect(plan.alerts).toEqual([]);
  });

  it("invites nobody when the desired roster is empty", () => {
    const { r } = makeReconciler();
    const plan = r.plan("!p:localhost", [], members([OP, "leave"]));
    expect(plan.invite).toEqual([]);
  });

  it("treats joined/invited members as healthy (no invite, clears prior state)", () => {
    const { r } = makeReconciler();
    const plan = r.plan(
      "!p:localhost",
      [BOT, OP],
      members([BOT, "join"], [OP, "invite"]),
    );
    expect(plan.invite).toEqual([]);
    expect(plan.alerts).toEqual([]);
  });

  it("re-invites a missing service account WITHOUT cap (every pass)", () => {
    const { r, clock } = makeReconciler();
    for (let i = 0; i < 10; i++) {
      clock.t += 1_000_000;
      const plan = r.plan("!p:localhost", [BOT], members([BOT, "leave"]));
      expect(plan.invite).toEqual([BOT]);
      expect(plan.alerts).toEqual([]);
    }
  });

  it("re-invites an absent (never-joined) service account too", () => {
    const { r } = makeReconciler();
    const plan = r.plan("!p:localhost", [BOT], []);
    expect(plan.invite).toEqual([BOT]);
  });

  it("caps a human operator at maxAttempts, spaced by the cooldown, then alerts once", () => {
    const { r, clock } = makeReconciler({ maxAttempts: 2, cooldownMs: 1000 });
    const desired = [OP];

    // Attempt 1 (immediate).
    expect(r.plan("!p:localhost", desired, []).invite).toEqual([OP]);
    // Within cooldown → skipped.
    clock.t += 500;
    expect(r.plan("!p:localhost", desired, []).invite).toEqual([]);
    // After cooldown → attempt 2.
    clock.t += 600;
    expect(r.plan("!p:localhost", desired, []).invite).toEqual([OP]);
    // Cap reached → no invite, one operator_capped alert.
    clock.t += 5000;
    const capped = r.plan("!p:localhost", desired, []);
    expect(capped.invite).toEqual([]);
    expect(capped.alerts).toHaveLength(1);
    expect(capped.alerts[0]).toMatchObject({ kind: "operator_capped", userId: OP });
    // The alert is latched: it does not re-fire on subsequent passes.
    expect(r.plan("!p:localhost", desired, []).alerts).toEqual([]);
  });

  it("NEVER re-invites a banned member and raises member_banned once", () => {
    const { r } = makeReconciler();
    const banned = members([BOT, "ban"], [OP, "ban"]);
    const first = r.plan("!p:localhost", [BOT, OP], banned);
    expect(first.invite).toEqual([]);
    expect(first.alerts.map((a) => a.kind)).toEqual(["member_banned", "member_banned"]);
    // Latched: a second pass over the same bans raises nothing new.
    const second = r.plan("!p:localhost", [BOT, OP], banned);
    expect(second.invite).toEqual([]);
    expect(second.alerts).toEqual([]);
  });

  it("clears a latched cap alert once the operator rejoins, then re-arms", () => {
    const { r, clock } = makeReconciler({ maxAttempts: 1, cooldownMs: 0 });
    const desired = [OP];
    // Drive to the cap → one alert.
    expect(r.plan("!p:localhost", desired, []).invite).toEqual([OP]);
    const capped = r.plan("!p:localhost", desired, []);
    expect(capped.invite).toEqual([]);
    expect(capped.alerts).toHaveLength(1);
    // Operator rejoins → attempt + alert state cleared.
    expect(r.plan("!p:localhost", desired, members([OP, "join"])).alerts).toEqual([]);
    // Leaves again → re-armed, so it invites and can alert once more.
    clock.t += 1;
    expect(r.plan("!p:localhost", desired, []).invite).toEqual([OP]);
    expect(r.plan("!p:localhost", desired, []).alerts).toHaveLength(1);
  });

  it("scopes attempt/alert state per room (two portals reconcile independently)", () => {
    const { r } = makeReconciler({ maxAttempts: 1, cooldownMs: 0 });
    const desired = [OP];
    expect(r.plan("!a:localhost", desired, []).invite).toEqual([OP]);
    // Room b is fresh: its first attempt is independent of room a.
    expect(r.plan("!b:localhost", desired, []).invite).toEqual([OP]);
    // Room a is now capped; room b is also capped — each alerts once.
    expect(r.plan("!a:localhost", desired, []).alerts).toHaveLength(1);
    expect(r.plan("!b:localhost", desired, []).alerts).toHaveLength(1);
  });
});
