/**
 * Portal membership: the auto-invite roster + G.1 step-4a re-invite
 * reconciliation (DESIGN.md Part J / G.1 step 4a / Part N `reinvite_*`, M7).
 *
 * Two concerns live together because they share one roster:
 *  - the **desired membership** (`autoInviteUsers`): the DSH-Movie service bot +
 *    the human operators a portal invites at creation (E.2) and keeps in sync
 *    afterwards (step 4a). This is the M7 headline "auto-invite the DSH-Movie bot
 *    to portals" — the MXIDs come from the environment, never hardcoded.
 *  - the **re-invite policy**: on every inbound for an *existing* portal, diff the
 *    desired roster against the room's current members and re-invite whoever is
 *    missing — the DSH-Movie bot without cap (its absence breaks the core
 *    function), human operators with a gentle capped backoff, and NEVER a banned
 *    member (a ban is an explicit operator decision).
 *
 * Pure: {@link MembershipReconciler} holds only attempt/alert bookkeeping and
 * decides *who* to re-invite; the inbound pipeline executes the `getMembers` /
 * `invite` calls against the injectable `MatrixClient`, so the whole thing runs
 * offline against fakes (DESIGN.md Part L verifier). Secrets never appear here
 * (I.3): these are MXIDs, power levels, and policy toggles.
 */
import type { MemberState, Membership } from "./matrix/client.js";

/// ---------------------------------------------------------------------------
/// Re-invite policy (Part N: reinvite_on_leave / _max_attempts / _cooldown_ms).
/// ---------------------------------------------------------------------------

/** The G.1 step-4a re-invite policy for one bridge (bridge-instance-global). */
export interface ReinviteConfig {
  /** `reinvite_on_leave` (default on): heal membership drift on every inbound. */
  enabled: boolean;
  /**
   * `reinvite_max_attempts` (default 3): the cap for HUMAN operators. Service
   * accounts (the DSH-Movie bot) are re-invited until rejoined with no cap.
   */
  maxAttempts: number;
  /** `reinvite_cooldown_ms` (default 600000): min spacing between operator attempts. */
  cooldownMs: number;
  /**
   * Service-account MXIDs (the DSH-Movie bot) re-invited without cap. Everyone
   * else in the roster is treated as a capped human operator.
   */
  serviceAccounts: readonly string[];
}

/** Default re-invite posture (Part N): on, 3 attempts, 10-min cooldown, no bots. */
export const DEFAULT_REINVITE_CONFIG: ReinviteConfig = {
  enabled: true,
  maxAttempts: 3,
  cooldownMs: 600_000,
  serviceAccounts: [],
};

/// ---------------------------------------------------------------------------
/// Membership roster (the desired `autoInviteUsers`) + env loader.
/// ---------------------------------------------------------------------------

/** The resolved portal-membership config for one bridge. */
export interface MembershipConfig {
  /**
   * Ordered MXID → power level (DSH-Movie bots first, then operators) fed into
   * `PortalConfig.autoInviteUsers` (E.2 invite list + power levels).
   */
  autoInviteUsers: Record<string, number>;
  /** The DSH-Movie service-bot MXIDs (uncapped re-invite). */
  serviceAccounts: string[];
  /** The re-invite policy. */
  reinvite: ReinviteConfig;
}

/** Default power level for the DSH-Movie service bot (`dsh_bot_power_level`). */
export const DEFAULT_DSH_BOT_POWER_LEVEL = 50;
/** Default power level for a human operator (`operator_power_level`). */
export const DEFAULT_OPERATOR_POWER_LEVEL = 50;

/** Environment variable names (unprefixed: shared by all three bridges). */
export const MEMBERSHIP_ENV = {
  dshBotMxids: "DSH_BOT_MXIDS",
  operatorMxids: "OPERATOR_MXIDS",
  dshBotPowerLevel: "DSH_BOT_POWER_LEVEL",
  operatorPowerLevel: "OPERATOR_POWER_LEVEL",
  reinviteOnLeave: "REINVITE_ON_LEAVE",
  reinviteMaxAttempts: "REINVITE_MAX_ATTEMPTS",
  reinviteCooldownMs: "REINVITE_COOLDOWN_MS",
} as const;

type Env = Record<string, string | undefined>;

function envBool(env: Env, key: string, fallback: boolean): boolean {
  const raw = env[key];
  if (raw === undefined) return fallback;
  const v = raw.trim().toLowerCase();
  if (v === "") return fallback;
  if (["1", "true", "yes", "on"].includes(v)) return true;
  if (["0", "false", "no", "off"].includes(v)) return false;
  return fallback;
}

function envInt(env: Env, key: string, fallback: number): number {
  const raw = env[key];
  if (raw === undefined) return fallback;
  const n = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(n) ? n : fallback;
}

function envList(env: Env, key: string): string[] {
  const raw = env[key];
  if (raw === undefined) return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/**
 * Build the membership roster + re-invite policy from the environment. Pure:
 * `env` is injected so tests need no real process env. The DSH-Movie bots are
 * inserted first (so `Object.keys` order puts the service account ahead of the
 * operators, matching the E.2 invite-list order); an MXID listed as both a bot
 * and an operator keeps its bot power level and stays a service account.
 */
export function loadMembershipConfigFromEnv(
  env: Env = process.env as Env,
): MembershipConfig {
  const dshBots = envList(env, MEMBERSHIP_ENV.dshBotMxids);
  const operators = envList(env, MEMBERSHIP_ENV.operatorMxids);
  const dshPl = envInt(
    env,
    MEMBERSHIP_ENV.dshBotPowerLevel,
    DEFAULT_DSH_BOT_POWER_LEVEL,
  );
  const opPl = envInt(
    env,
    MEMBERSHIP_ENV.operatorPowerLevel,
    DEFAULT_OPERATOR_POWER_LEVEL,
  );

  const autoInviteUsers: Record<string, number> = {};
  for (const mxid of dshBots) autoInviteUsers[mxid] = dshPl;
  for (const mxid of operators) {
    if (!(mxid in autoInviteUsers)) autoInviteUsers[mxid] = opPl;
  }

  const reinvite: ReinviteConfig = {
    enabled: envBool(
      env,
      MEMBERSHIP_ENV.reinviteOnLeave,
      DEFAULT_REINVITE_CONFIG.enabled,
    ),
    maxAttempts: envInt(
      env,
      MEMBERSHIP_ENV.reinviteMaxAttempts,
      DEFAULT_REINVITE_CONFIG.maxAttempts,
    ),
    cooldownMs: envInt(
      env,
      MEMBERSHIP_ENV.reinviteCooldownMs,
      DEFAULT_REINVITE_CONFIG.cooldownMs,
    ),
    serviceAccounts: dshBots,
  };

  return { autoInviteUsers, serviceAccounts: dshBots, reinvite };
}

/// ---------------------------------------------------------------------------
/// G.1 step-4a reconciler (pure decision + attempt/alert bookkeeping).
/// ---------------------------------------------------------------------------

/** Why a re-invite was withheld (raised to the control room / `/health`). */
export type ReinviteAlertKind = "operator_capped" | "member_banned";

/** A single step-4a alert (capped operator, or a banned member we won't re-invite). */
export interface ReinviteAlert {
  kind: ReinviteAlertKind;
  roomId: string;
  userId: string;
  /** Operator-facing reason (control-room notice / structured log; never secrets). */
  detail: string;
}

/** The outcome of one reconciliation pass over a portal's desired roster. */
export interface ReinvitePlan {
  /** MXIDs to (re-)invite now, in roster order. */
  invite: string[];
  /** Alerts raised this pass (deduped: each fires once until the member recovers). */
  alerts: ReinviteAlert[];
}

interface AttemptState {
  attempts: number;
  lastAttemptAt: number;
}

/**
 * The G.1 step-4a membership reconciler. Holds per-`(room, user)` re-invite
 * attempt state + a latch so a capped/banned alert fires once (not on every
 * inbound). {@link plan} is pure with respect to the homeserver — the caller
 * passes the current member list and executes the returned invites — so it is
 * fully unit-testable and identical in shape to the Rust parity (Batch C).
 */
export class MembershipReconciler {
  private readonly cfg: ReinviteConfig;
  private readonly now: () => number;
  private readonly serviceAccounts: Set<string>;
  private readonly attempts = new Map<string, AttemptState>();
  private readonly alerted = new Set<string>();

  constructor(
    cfg: ReinviteConfig = DEFAULT_REINVITE_CONFIG,
    now: () => number = () => Date.now(),
  ) {
    this.cfg = cfg;
    this.now = now;
    this.serviceAccounts = new Set(cfg.serviceAccounts);
  }

  private static attemptKey(roomId: string, userId: string): string {
    return `${roomId}\u0000${userId}`;
  }

  private static alertKey(
    kind: ReinviteAlertKind,
    roomId: string,
    userId: string,
  ): string {
    return `${kind}\u0000${roomId}\u0000${userId}`;
  }

  /**
   * Diff the desired roster against the room's current members and decide who to
   * re-invite (G.1 step 4a):
   *  - **joined / invited** → healthy; clear any prior attempt + alert state;
   *  - **banned** → NEVER re-invite; raise `member_banned` once;
   *  - **left / absent, service account** → re-invite (uncapped, until rejoined);
   *  - **left / absent, operator** → re-invite up to `maxAttempts`, spaced by
   *    `cooldownMs`; after the cap, stop + raise `operator_capped` once.
   */
  plan(
    roomId: string,
    desired: readonly string[],
    current: readonly MemberState[],
  ): ReinvitePlan {
    const invite: string[] = [];
    const alerts: ReinviteAlert[] = [];
    if (!this.cfg.enabled) return { invite, alerts };

    const now = this.now();
    const membershipOf = new Map<string, Membership>();
    for (const m of current) membershipOf.set(m.userId, m.membership);

    for (const userId of desired) {
      const membership = membershipOf.get(userId);

      if (membership === "join" || membership === "invite") {
        this.attempts.delete(MembershipReconciler.attemptKey(roomId, userId));
        this.clearAlerts(roomId, userId);
        continue;
      }

      if (membership === "ban") {
        const alert = this.raise(
          "member_banned",
          roomId,
          userId,
          `${userId} is banned in ${roomId}; not re-inviting (a ban is an explicit operator decision).`,
        );
        if (alert) alerts.push(alert);
        continue;
      }

      // Missing: left, or never joined.
      if (this.serviceAccounts.has(userId)) {
        invite.push(userId);
        continue;
      }

      const key = MembershipReconciler.attemptKey(roomId, userId);
      const state = this.attempts.get(key) ?? { attempts: 0, lastAttemptAt: 0 };
      if (state.attempts >= this.cfg.maxAttempts) {
        const alert = this.raise(
          "operator_capped",
          roomId,
          userId,
          `${userId} is absent from ${roomId}; stopped re-inviting after ${state.attempts} attempts (reinvite_max_attempts reached).`,
        );
        if (alert) alerts.push(alert);
        continue;
      }
      // Space operator attempts by the cooldown (the first attempt is immediate).
      if (state.attempts > 0 && now - state.lastAttemptAt < this.cfg.cooldownMs) {
        continue;
      }
      this.attempts.set(key, {
        attempts: state.attempts + 1,
        lastAttemptAt: now,
      });
      invite.push(userId);
    }

    return { invite, alerts };
  }

  /** Latch an alert so it fires once until the member recovers (null if already latched). */
  private raise(
    kind: ReinviteAlertKind,
    roomId: string,
    userId: string,
    detail: string,
  ): ReinviteAlert | null {
    const key = MembershipReconciler.alertKey(kind, roomId, userId);
    if (this.alerted.has(key)) return null;
    this.alerted.add(key);
    return { kind, roomId, userId, detail };
  }

  private clearAlerts(roomId: string, userId: string): void {
    this.alerted.delete(
      MembershipReconciler.alertKey("operator_capped", roomId, userId),
    );
    this.alerted.delete(
      MembershipReconciler.alertKey("member_banned", roomId, userId),
    );
  }
}
