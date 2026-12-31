//! Portal membership: the auto-invite roster + G.1 step-4a re-invite
//! reconciliation (DESIGN.md Part J / G.1 step 4a / Part N `reinvite_*`, M7).
//! A native Rust projection of `packages/core/src/membership.ts`.
//!
//! Two concerns live together because they share one roster:
//!  - the **desired membership** (`auto_invite_users`): the DSH-Movie service bot +
//!    the human operators a portal invites at creation (E.2) and keeps in sync
//!    afterwards (step 4a). The MXIDs come from the environment, never hardcoded.
//!  - the **re-invite policy**: on every inbound for an *existing* portal, diff the
//!    desired roster against the room's current members and re-invite whoever is
//!    missing — the DSH-Movie bot without cap (its absence breaks the core
//!    function), human operators with a gentle capped backoff, and NEVER a banned
//!    member (a ban is an explicit operator decision).
//!
//! [`MembershipReconciler::plan`] is pure with respect to the homeserver: the
//! caller passes the current member list + the clock and executes the returned
//! invites, so the whole thing runs offline against fakes (DESIGN.md Part L
//! verifier) and is byte-identical in shape to the TS twin. Secrets never appear
//! here (I.3): these are MXIDs, power levels, and policy toggles.

use std::collections::{HashMap, HashSet};
use std::sync::Mutex;

use crate::matrix::client::{MemberState, Membership};

// ---------------------------------------------------------------------------
// Re-invite policy (Part N: reinvite_on_leave / _max_attempts / _cooldown_ms).
// ---------------------------------------------------------------------------

/// The G.1 step-4a re-invite policy for one bridge (bridge-instance-global).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReinviteConfig {
    /// `reinvite_on_leave` (default on): heal membership drift on every inbound.
    pub enabled: bool,
    /// `reinvite_max_attempts` (default 3): the cap for HUMAN operators. Service
    /// accounts (the DSH-Movie bot) are re-invited until rejoined with no cap.
    pub max_attempts: u32,
    /// `reinvite_cooldown_ms` (default 600000): min spacing between operator attempts.
    pub cooldown_ms: i64,
    /// Service-account MXIDs (the DSH-Movie bot) re-invited without cap. Everyone
    /// else in the roster is treated as a capped human operator.
    pub service_accounts: Vec<String>,
}

/// Default re-invite posture (Part N): on, 3 attempts, 10-min cooldown, no bots.
pub const DEFAULT_REINVITE_CONFIG: ReinviteConfig = ReinviteConfig {
    enabled: true,
    max_attempts: 3,
    cooldown_ms: 600_000,
    service_accounts: Vec::new(),
};

// ---------------------------------------------------------------------------
// Membership roster (the desired `auto_invite_users`) + env loader.
// ---------------------------------------------------------------------------

/// Default power level for the DSH-Movie service bot (`dsh_bot_power_level`).
pub const DEFAULT_DSH_BOT_POWER_LEVEL: i64 = 50;
/// Default power level for a human operator (`operator_power_level`).
pub const DEFAULT_OPERATOR_POWER_LEVEL: i64 = 50;

/// Environment variable names (unprefixed: shared by all three bridges).
pub const ENV_DSH_BOT_MXIDS: &str = "DSH_BOT_MXIDS";
pub const ENV_OPERATOR_MXIDS: &str = "OPERATOR_MXIDS";
pub const ENV_DSH_BOT_POWER_LEVEL: &str = "DSH_BOT_POWER_LEVEL";
pub const ENV_OPERATOR_POWER_LEVEL: &str = "OPERATOR_POWER_LEVEL";
pub const ENV_REINVITE_ON_LEAVE: &str = "REINVITE_ON_LEAVE";
pub const ENV_REINVITE_MAX_ATTEMPTS: &str = "REINVITE_MAX_ATTEMPTS";
pub const ENV_REINVITE_COOLDOWN_MS: &str = "REINVITE_COOLDOWN_MS";

/// The resolved portal-membership config for one bridge.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MembershipConfig {
    /// Ordered MXID → power level (DSH-Movie bots first, then operators) fed into
    /// `PortalConfig.auto_invite_users` (E.2 invite list + power levels).
    pub auto_invite_users: Vec<(String, i64)>,
    /// The DSH-Movie service-bot MXIDs (uncapped re-invite).
    pub service_accounts: Vec<String>,
    /// The re-invite policy.
    pub reinvite: ReinviteConfig,
}

fn env_bool(map: &HashMap<String, String>, key: &str, fallback: bool) -> bool {
    match map.get(key) {
        None => fallback,
        Some(raw) => {
            let v = raw.trim().to_ascii_lowercase();
            if v.is_empty() {
                return fallback;
            }
            match v.as_str() {
                "1" | "true" | "yes" | "on" => true,
                "0" | "false" | "no" | "off" => false,
                _ => fallback,
            }
        }
    }
}

fn env_int(map: &HashMap<String, String>, key: &str, fallback: i64) -> i64 {
    match map.get(key) {
        None => fallback,
        Some(raw) => raw.trim().parse::<i64>().unwrap_or(fallback),
    }
}

fn env_list(map: &HashMap<String, String>, key: &str) -> Vec<String> {
    match map.get(key) {
        None => Vec::new(),
        Some(raw) => raw
            .split(',')
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect(),
    }
}

/// Build the membership roster + re-invite policy from an arbitrary key/value
/// source (testable). Pure: `vars` is injected so tests need no real process env.
/// The DSH-Movie bots are inserted first (so the order puts the service account
/// ahead of the operators, matching the E.2 invite-list order); an MXID listed as
/// both a bot and an operator keeps its bot power level and stays a service account.
pub fn membership_config_from_map<I, K, V>(vars: I) -> MembershipConfig
where
    I: IntoIterator<Item = (K, V)>,
    K: Into<String>,
    V: Into<String>,
{
    let map: HashMap<String, String> = vars
        .into_iter()
        .map(|(k, v)| (k.into(), v.into()))
        .collect();

    let dsh_bots = env_list(&map, ENV_DSH_BOT_MXIDS);
    let operators = env_list(&map, ENV_OPERATOR_MXIDS);
    let dsh_pl = env_int(&map, ENV_DSH_BOT_POWER_LEVEL, DEFAULT_DSH_BOT_POWER_LEVEL);
    let op_pl = env_int(&map, ENV_OPERATOR_POWER_LEVEL, DEFAULT_OPERATOR_POWER_LEVEL);

    let mut auto_invite_users: Vec<(String, i64)> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for mxid in &dsh_bots {
        if seen.insert(mxid.clone()) {
            auto_invite_users.push((mxid.clone(), dsh_pl));
        }
    }
    for mxid in &operators {
        if seen.insert(mxid.clone()) {
            auto_invite_users.push((mxid.clone(), op_pl));
        }
    }

    let reinvite = ReinviteConfig {
        enabled: env_bool(&map, ENV_REINVITE_ON_LEAVE, DEFAULT_REINVITE_CONFIG.enabled),
        max_attempts: env_int(
            &map,
            ENV_REINVITE_MAX_ATTEMPTS,
            DEFAULT_REINVITE_CONFIG.max_attempts as i64,
        )
        .max(0) as u32,
        cooldown_ms: env_int(
            &map,
            ENV_REINVITE_COOLDOWN_MS,
            DEFAULT_REINVITE_CONFIG.cooldown_ms,
        ),
        service_accounts: dsh_bots.clone(),
    };

    MembershipConfig {
        auto_invite_users,
        service_accounts: dsh_bots,
        reinvite,
    }
}

/// Build the membership roster + re-invite policy from the process environment.
pub fn membership_config_from_env() -> MembershipConfig {
    membership_config_from_map(std::env::vars())
}

// ---------------------------------------------------------------------------
// G.1 step-4a reconciler (pure decision + attempt/alert bookkeeping).
// ---------------------------------------------------------------------------

/// Why a re-invite was withheld (raised to the control room / `/health`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ReinviteAlertKind {
    OperatorCapped,
    MemberBanned,
}

impl ReinviteAlertKind {
    /// The stable wire spelling (mirrors the TS `ReinviteAlertKind`).
    pub fn as_str(self) -> &'static str {
        match self {
            ReinviteAlertKind::OperatorCapped => "operator_capped",
            ReinviteAlertKind::MemberBanned => "member_banned",
        }
    }
}

/// A single step-4a alert (capped operator, or a banned member we won't re-invite).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReinviteAlert {
    pub kind: ReinviteAlertKind,
    pub room_id: String,
    pub user_id: String,
    /// Operator-facing reason (control-room notice / structured log; never secrets).
    pub detail: String,
}

/// The outcome of one reconciliation pass over a portal's desired roster.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct ReinvitePlan {
    /// MXIDs to (re-)invite now, in roster order.
    pub invite: Vec<String>,
    /// Alerts raised this pass (deduped: each fires once until the member recovers).
    pub alerts: Vec<ReinviteAlert>,
}

#[derive(Debug, Clone, Copy)]
struct AttemptState {
    attempts: u32,
    last_attempt_at: i64,
}

/// The G.1 step-4a membership reconciler. Holds per-`(room, user)` re-invite
/// attempt state + a latch so a capped/banned alert fires once (not on every
/// inbound). [`plan`](Self::plan) is pure with respect to the homeserver — the
/// caller passes the current member list + the clock and executes the returned
/// invites — so it is fully unit-testable and identical in shape to the TS twin.
/// The bookkeeping is behind a `Mutex` so the reconciler can live in the `&self`
/// adapter and stay `Send + Sync`.
pub struct MembershipReconciler {
    cfg: ReinviteConfig,
    service_accounts: HashSet<String>,
    attempts: Mutex<HashMap<(String, String), AttemptState>>,
    alerted: Mutex<HashSet<(ReinviteAlertKind, String, String)>>,
}

impl std::fmt::Debug for MembershipReconciler {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("MembershipReconciler")
            .field("cfg", &self.cfg)
            .finish_non_exhaustive()
    }
}

impl MembershipReconciler {
    /// Build a reconciler from a re-invite policy (the service-account set is the
    /// policy's `service_accounts`).
    pub fn new(cfg: ReinviteConfig) -> Self {
        let service_accounts = cfg.service_accounts.iter().cloned().collect();
        Self {
            cfg,
            service_accounts,
            attempts: Mutex::new(HashMap::new()),
            alerted: Mutex::new(HashSet::new()),
        }
    }

    /// A reconciler with the default posture (on, 3 attempts, 10-min cooldown).
    pub fn with_defaults() -> Self {
        Self::new(DEFAULT_REINVITE_CONFIG.clone())
    }

    /// Diff the desired roster against the room's current members and decide who to
    /// re-invite (G.1 step 4a):
    ///  - **joined / invited** → healthy; clear any prior attempt + alert state;
    ///  - **banned** → NEVER re-invite; raise `member_banned` once;
    ///  - **left / absent, service account** → re-invite (uncapped, until rejoined);
    ///  - **left / absent, operator** → re-invite up to `max_attempts`, spaced by
    ///    `cooldown_ms`; after the cap, stop + raise `operator_capped` once.
    pub fn plan(
        &self,
        room_id: &str,
        desired: &[String],
        current: &[MemberState],
        now_ms: i64,
    ) -> ReinvitePlan {
        let mut plan = ReinvitePlan::default();
        if !self.cfg.enabled {
            return plan;
        }

        let membership_of: HashMap<&str, Membership> = current
            .iter()
            .map(|m| (m.user_id.as_str(), m.membership))
            .collect();

        let mut attempts = self.attempts.lock().unwrap();
        let mut alerted = self.alerted.lock().unwrap();

        for user_id in desired {
            match membership_of.get(user_id.as_str()).copied() {
                Some(Membership::Join) | Some(Membership::Invite) => {
                    attempts.remove(&(room_id.to_string(), user_id.clone()));
                    Self::clear_alerts(&mut alerted, room_id, user_id);
                    continue;
                }
                Some(Membership::Ban) => {
                    if let Some(alert) = Self::raise(
                        &mut alerted,
                        ReinviteAlertKind::MemberBanned,
                        room_id,
                        user_id,
                        format!(
                            "{user_id} is banned in {room_id}; not re-inviting \
                             (a ban is an explicit operator decision)."
                        ),
                    ) {
                        plan.alerts.push(alert);
                    }
                    continue;
                }
                // Missing: left, or never joined.
                _ => {}
            }

            if self.service_accounts.contains(user_id) {
                plan.invite.push(user_id.clone());
                continue;
            }

            let key = (room_id.to_string(), user_id.clone());
            let state = attempts.get(&key).copied().unwrap_or(AttemptState {
                attempts: 0,
                last_attempt_at: 0,
            });
            if state.attempts >= self.cfg.max_attempts {
                if let Some(alert) = Self::raise(
                    &mut alerted,
                    ReinviteAlertKind::OperatorCapped,
                    room_id,
                    user_id,
                    format!(
                        "{user_id} is absent from {room_id}; stopped re-inviting after {} \
                         attempts (reinvite_max_attempts reached).",
                        state.attempts
                    ),
                ) {
                    plan.alerts.push(alert);
                }
                continue;
            }
            // Space operator attempts by the cooldown (the first attempt is immediate).
            if state.attempts > 0 && now_ms - state.last_attempt_at < self.cfg.cooldown_ms {
                continue;
            }
            attempts.insert(
                key,
                AttemptState {
                    attempts: state.attempts + 1,
                    last_attempt_at: now_ms,
                },
            );
            plan.invite.push(user_id.clone());
        }

        plan
    }

    /// Latch an alert so it fires once until the member recovers (`None` if already latched).
    fn raise(
        alerted: &mut HashSet<(ReinviteAlertKind, String, String)>,
        kind: ReinviteAlertKind,
        room_id: &str,
        user_id: &str,
        detail: String,
    ) -> Option<ReinviteAlert> {
        let key = (kind, room_id.to_string(), user_id.to_string());
        if !alerted.insert(key) {
            return None;
        }
        Some(ReinviteAlert {
            kind,
            room_id: room_id.to_string(),
            user_id: user_id.to_string(),
            detail,
        })
    }

    fn clear_alerts(
        alerted: &mut HashSet<(ReinviteAlertKind, String, String)>,
        room_id: &str,
        user_id: &str,
    ) {
        alerted.remove(&(
            ReinviteAlertKind::OperatorCapped,
            room_id.to_string(),
            user_id.to_string(),
        ));
        alerted.remove(&(
            ReinviteAlertKind::MemberBanned,
            room_id.to_string(),
            user_id.to_string(),
        ));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn member(user_id: &str, membership: Membership) -> MemberState {
        MemberState {
            user_id: user_id.to_string(),
            membership,
        }
    }

    fn cfg(service_accounts: &[&str]) -> ReinviteConfig {
        ReinviteConfig {
            service_accounts: service_accounts.iter().map(|s| s.to_string()).collect(),
            ..DEFAULT_REINVITE_CONFIG.clone()
        }
    }

    #[test]
    fn env_loader_bots_first_then_operators() {
        let m = membership_config_from_map(vec![
            ("DSH_BOT_MXIDS", "@dsh-bot:localhost, @dsh2:localhost"),
            ("OPERATOR_MXIDS", "@alice:localhost, @dsh-bot:localhost"),
        ]);
        assert_eq!(
            m.auto_invite_users,
            vec![
                ("@dsh-bot:localhost".to_string(), 50),
                ("@dsh2:localhost".to_string(), 50),
                ("@alice:localhost".to_string(), 50),
            ]
        );
        // The bot listed as both stays a service account (bot power level, not duplicated).
        assert_eq!(
            m.service_accounts,
            vec!["@dsh-bot:localhost", "@dsh2:localhost"]
        );
        assert!(m.reinvite.enabled);
        assert_eq!(m.reinvite.max_attempts, 3);
        assert_eq!(m.reinvite.cooldown_ms, 600_000);
    }

    #[test]
    fn env_loader_honors_overrides() {
        let m = membership_config_from_map(vec![
            ("DSH_BOT_POWER_LEVEL", "80"),
            ("OPERATOR_POWER_LEVEL", "60"),
            ("REINVITE_ON_LEAVE", "off"),
            ("REINVITE_MAX_ATTEMPTS", "5"),
            ("REINVITE_COOLDOWN_MS", "1000"),
            ("DSH_BOT_MXIDS", "@bot:localhost"),
            ("OPERATOR_MXIDS", "@op:localhost"),
        ]);
        assert_eq!(m.auto_invite_users[0], ("@bot:localhost".to_string(), 80));
        assert_eq!(m.auto_invite_users[1], ("@op:localhost".to_string(), 60));
        assert!(!m.reinvite.enabled);
        assert_eq!(m.reinvite.max_attempts, 5);
        assert_eq!(m.reinvite.cooldown_ms, 1000);
    }

    #[test]
    fn disabled_policy_is_a_noop() {
        let r = MembershipReconciler::new(ReinviteConfig {
            enabled: false,
            ..cfg(&["@bot:localhost"])
        });
        let plan = r.plan("!r:localhost", &["@bot:localhost".to_string()], &[], 0);
        assert!(plan.invite.is_empty());
        assert!(plan.alerts.is_empty());
    }

    #[test]
    fn healthy_members_clear_state() {
        let r = MembershipReconciler::new(cfg(&["@bot:localhost"]));
        let plan = r.plan(
            "!r:localhost",
            &["@bot:localhost".to_string(), "@op:localhost".to_string()],
            &[
                member("@bot:localhost", Membership::Join),
                member("@op:localhost", Membership::Invite),
            ],
            0,
        );
        assert!(plan.invite.is_empty());
        assert!(plan.alerts.is_empty());
    }

    #[test]
    fn service_account_reinvited_uncapped() {
        let r = MembershipReconciler::new(cfg(&["@bot:localhost"]));
        // Even after many passes with no recovery, the bot keeps being re-invited.
        for t in 0..10 {
            let plan = r.plan(
                "!r:localhost",
                &["@bot:localhost".to_string()],
                &[],
                t * 1_000,
            );
            assert_eq!(plan.invite, vec!["@bot:localhost".to_string()]);
            assert!(plan.alerts.is_empty());
        }
    }

    #[test]
    fn operator_capped_then_alerts_once() {
        let r = MembershipReconciler::new(cfg(&[]));
        let desired = ["@op:localhost".to_string()];
        // Attempts spaced beyond the cooldown so all 3 land, then the cap stops.
        let mut invites = 0;
        let mut capped_alerts = 0;
        for t in 0..6 {
            let plan = r.plan("!r:localhost", &desired, &[], t * 600_000);
            invites += plan.invite.len();
            capped_alerts += plan
                .alerts
                .iter()
                .filter(|a| a.kind == ReinviteAlertKind::OperatorCapped)
                .count();
        }
        assert_eq!(invites, 3); // max_attempts
        assert_eq!(capped_alerts, 1); // latched: fires once
    }

    #[test]
    fn operator_cooldown_spaces_attempts() {
        let r = MembershipReconciler::new(cfg(&[]));
        let desired = ["@op:localhost".to_string()];
        // First attempt is immediate; the next (inside the cooldown) is withheld.
        assert_eq!(r.plan("!r:localhost", &desired, &[], 0).invite.len(), 1);
        assert_eq!(
            r.plan("!r:localhost", &desired, &[], 1000).invite.len(),
            0,
            "second attempt inside the 10-min cooldown is withheld"
        );
        // After the cooldown elapses, the next attempt lands.
        assert_eq!(
            r.plan("!r:localhost", &desired, &[], 600_000).invite.len(),
            1
        );
    }

    #[test]
    fn banned_member_never_reinvited_alerts_once() {
        let r = MembershipReconciler::new(cfg(&["@bot:localhost"]));
        let desired = ["@bot:localhost".to_string()];
        let current = [member("@bot:localhost", Membership::Ban)];
        let first = r.plan("!r:localhost", &desired, &current, 0);
        assert!(first.invite.is_empty());
        assert_eq!(first.alerts.len(), 1);
        assert_eq!(first.alerts[0].kind, ReinviteAlertKind::MemberBanned);
        // Latched: a second pass raises nothing.
        let second = r.plan("!r:localhost", &desired, &current, 1000);
        assert!(second.alerts.is_empty());
    }

    #[test]
    fn recovery_clears_latched_alert() {
        let r = MembershipReconciler::new(cfg(&[]));
        let desired = ["@op:localhost".to_string()];
        // Land all 3 attempts (spaced by the cooldown) without tripping the cap.
        for t in 0..3 {
            r.plan("!r:localhost", &desired, &[], t * 600_000);
        }
        // The next pass is at the cap: the OperatorCapped alert fires (fresh).
        let capped = r.plan("!r:localhost", &desired, &[], 3 * 600_000);
        assert!(capped
            .alerts
            .iter()
            .any(|a| a.kind == ReinviteAlertKind::OperatorCapped));
        // The operator rejoins: state clears.
        let recovered = r.plan(
            "!r:localhost",
            &desired,
            &[member("@op:localhost", Membership::Join)],
            4 * 600_000,
        );
        assert!(recovered.invite.is_empty());
        assert!(recovered.alerts.is_empty());
        // Leaving again restarts from a clean slate (immediate invite, no cap alert).
        let again = r.plan("!r:localhost", &desired, &[], 5 * 600_000);
        assert_eq!(again.invite, vec!["@op:localhost".to_string()]);
        assert!(again.alerts.is_empty());
    }
}
