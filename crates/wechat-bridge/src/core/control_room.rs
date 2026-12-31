//! Control-room command surface (DESIGN.md Part G.3 / M6). A native Rust projection
//! of `packages/core/src/control-room.ts`. Pure logic: parses `!`-prefixed operator
//! commands and renders feedback as `m.notice` events (NOTICE-1 — never an
//! actionable `m.text`, so no bot↔bot loop).

use serde::{Deserialize, Serialize};

use crate::persist::store::PortalRow;

use super::health::HealthReport;

/// The control-command prefix.
pub const CONTROL_PREFIX: char = '!';

/// Recognized control-room commands.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ControlCommandName {
    Status,
    ListPortals,
    RetryFailed,
    Login,
    Help,
}

impl ControlCommandName {
    /// The kebab-case wire/display string (`"status"`, `"list-portals"`, …).
    pub fn as_str(self) -> &'static str {
        match self {
            ControlCommandName::Status => "status",
            ControlCommandName::ListPortals => "list-portals",
            ControlCommandName::RetryFailed => "retry-failed",
            ControlCommandName::Login => "login",
            ControlCommandName::Help => "help",
        }
    }
}

/// A parsed `!<verb> [args…]` command.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedCommand {
    pub name: ControlCommandName,
    pub args: Vec<String>,
    pub raw: String,
}

/// `m.notice` feedback event (NOTICE-1).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NoticeEvent {
    #[serde(rename = "msgtype")]
    pub msgtype: String,
    pub body: String,
}

fn notice(body: String) -> NoticeEvent {
    NoticeEvent {
        msgtype: "m.notice".to_string(),
        body,
    }
}

fn login_platforms() -> [&'static str; 3] {
    ["wechat", "wecom", "dingtalk"]
}

fn verb_command(token: &str) -> Option<ControlCommandName> {
    match token {
        "status" => Some(ControlCommandName::Status),
        "list-portals" => Some(ControlCommandName::ListPortals),
        "retry-failed" => Some(ControlCommandName::RetryFailed),
        "help" => Some(ControlCommandName::Help),
        _ => None,
    }
}

/// Parse a control-room message body. Returns `None` when it is not a recognized
/// command. Supports `!<verb> [args…]` and the platform-login form
/// `!<platform> login` (e.g. `!wechat login`).
pub fn parse_control_command(body: &str) -> Option<ParsedCommand> {
    let trimmed = body.trim();
    if !trimmed.starts_with(CONTROL_PREFIX) {
        return None;
    }
    let tokens: Vec<&str> = trimmed[CONTROL_PREFIX.len_utf8()..]
        .split_whitespace()
        .collect();
    if tokens.is_empty() {
        return None;
    }
    let raw = trimmed.to_string();

    if let Some(verb) = verb_command(tokens[0]) {
        return Some(ParsedCommand {
            name: verb,
            args: tokens[1..].iter().map(|s| s.to_string()).collect(),
            raw,
        });
    }

    if tokens.len() >= 2 && tokens[1] == "login" && login_platforms().contains(&tokens[0]) {
        let mut args = vec![tokens[0].to_string()];
        args.extend(tokens[2..].iter().map(|s| s.to_string()));
        return Some(ParsedCommand {
            name: ControlCommandName::Login,
            args,
            raw,
        });
    }

    None
}

/// Render the `!help` body.
pub fn render_help_notice() -> NoticeEvent {
    notice(
        [
            "Available commands:",
            "  !status            adapter/Synapse health",
            "  !list-portals      mapped portal rooms",
            "  !retry-failed      re-queue failed outbox entries",
            "  !<platform> login  start QR/login flow (wechat|wecom|dingtalk)",
            "  !help              this message",
        ]
        .join("\n"),
    )
}

/// Render the `!status` body (overall + per-adapter lines).
pub fn render_status_notice(h: &HealthReport) -> NoticeEvent {
    let mut lines = vec![
        format!("status: {} (http {})", h.status.as_str(), h.http_status),
        format!("synapse: {}  ffmpeg: {}", h.synapse, h.ffmpeg),
    ];
    for (platform, a) in &h.adapters {
        let mut line = format!(
            "  {}: {} connected={} accounts={}",
            platform.as_str(),
            a.status.as_str(),
            a.connected,
            a.accounts
        );
        if let Some(last) = a.last_event_at {
            line.push_str(&format!(" lastEventAt={last}"));
        }
        if let Some(err) = &a.last_error {
            line.push_str(&format!(" lastError={err}"));
        }
        lines.push(line);
    }
    notice(lines.join("\n"))
}

/// Render the `!list-portals` body.
pub fn render_portals_notice(portals: &[PortalRow]) -> NoticeEvent {
    if portals.is_empty() {
        return notice("No portals mapped yet.".to_string());
    }
    let mut lines = vec![format!("Portals ({}):", portals.len())];
    for p in portals {
        lines.push(format!(
            "  {} {} -> {}",
            p.platform.as_str(),
            p.remote_conversation_id,
            p.matrix_room_id
        ));
    }
    notice(lines.join("\n"))
}

/// Render the `!retry-failed` body.
pub fn render_retry_failed_notice(requeued: usize) -> NoticeEvent {
    let suffix = if requeued == 1 { "y" } else { "ies" };
    notice(format!("Re-queued {requeued} failed outbox entr{suffix}."))
}

/// Render the `!<platform> login` body.
pub fn render_login_notice(platform: &str, expires_in_seconds: Option<u64>) -> NoticeEvent {
    let hint = match expires_in_seconds {
        Some(s) => format!(" (QR expires in ~{s}s)"),
        None => String::new(),
    };
    notice(format!("Starting {platform} login flow{hint}."))
}

// -- I.11 control-room authorization (two-layer: PL + MXID allowlist) -------

/// The privilege tier of a command (I.11). Read/diagnostic and state-changing
/// commands both require PL ≥ `min_pl_write`; destructive commands (an extension
/// point, NOT built in M6) would require PL ≥ `min_pl_destructive`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CommandTier {
    Read,
    Write,
    Destructive,
}

/// The M6 command set is read/write only — no destructive commands are built.
pub fn command_tier(cmd: &ParsedCommand) -> CommandTier {
    match cmd.name {
        ControlCommandName::Status | ControlCommandName::ListPortals | ControlCommandName::Help => {
            CommandTier::Read
        }
        ControlCommandName::RetryFailed | ControlCommandName::Login => CommandTier::Write,
    }
}

/// Control-room authz config (I.11 / M.6 env knobs). Commands are honored ONLY in
/// `control_room_ids`, ONLY from senders on the `admins` MXID allowlist, and ONLY
/// at or above the tier's power-level minimum.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ControlRoomAuthz {
    /// Room ids where commands are honored (never portal rooms).
    pub control_room_ids: Vec<String>,
    /// Operator MXID allowlist (`control_room_admins`).
    pub admins: Vec<String>,
    /// PL minimum for read/write commands (`control_room_min_pl_write`, default 50).
    pub min_pl_write: i64,
    /// PL minimum for destructive commands (`control_room_min_pl_destructive`, default 100).
    pub min_pl_destructive: i64,
}

impl Default for ControlRoomAuthz {
    /// Default authz posture: no control rooms, no admins (fail-closed).
    fn default() -> Self {
        ControlRoomAuthz {
            control_room_ids: Vec::new(),
            admins: Vec::new(),
            min_pl_write: 50,
            min_pl_destructive: 100,
        }
    }
}

/// Default authz posture: no control rooms, no admins (fail-closed).
pub fn default_control_room_authz() -> ControlRoomAuthz {
    ControlRoomAuthz::default()
}

/// The room/sender context a command arrived in (for the authz decision).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ControlCommandContext {
    pub room_id: String,
    pub sender: String,
    /// The sender's power level in `room_id` (0 when unset).
    pub sender_pl: i64,
}

/// Why a command was refused (I.11 reject+log+alert).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AuthzDenyReason {
    NotControlRoom,
    InsufficientPl,
    NotAllowlisted,
}

impl AuthzDenyReason {
    /// The wire/display string (`"not_control_room"`, …).
    pub fn as_str(self) -> &'static str {
        match self {
            AuthzDenyReason::NotControlRoom => "not_control_room",
            AuthzDenyReason::InsufficientPl => "insufficient_pl",
            AuthzDenyReason::NotAllowlisted => "not_allowlisted",
        }
    }
}

/// The outcome of the two-layer authz check.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AuthzDecision {
    Allow,
    Deny { reason: AuthzDenyReason },
}

/// The power level a tier requires under `authz`.
pub fn required_pl_for(tier: CommandTier, authz: &ControlRoomAuthz) -> i64 {
    match tier {
        CommandTier::Destructive => authz.min_pl_destructive,
        CommandTier::Read | CommandTier::Write => authz.min_pl_write,
    }
}

/// I.11 two-layer authz. Checks, in order: (1) the room is a configured control
/// room; (2) the sender meets the command tier's power-level minimum; (3) the
/// sender is on the MXID allowlist. Every layer must pass.
pub fn authorize_control_command(
    ctx: &ControlCommandContext,
    cmd: &ParsedCommand,
    authz: &ControlRoomAuthz,
) -> AuthzDecision {
    if !authz.control_room_ids.iter().any(|r| r == &ctx.room_id) {
        return AuthzDecision::Deny {
            reason: AuthzDenyReason::NotControlRoom,
        };
    }
    let required = required_pl_for(command_tier(cmd), authz);
    if ctx.sender_pl < required {
        return AuthzDecision::Deny {
            reason: AuthzDenyReason::InsufficientPl,
        };
    }
    if !authz.admins.iter().any(|a| a == &ctx.sender) {
        return AuthzDecision::Deny {
            reason: AuthzDenyReason::NotAllowlisted,
        };
    }
    AuthzDecision::Allow
}

/// The security `m.notice` posted on an unauthorized attempt (I.11: reject + log +
/// alert, never silently ignore). Deliberately echoes only the command VERB — no
/// args (which may carry MXIDs/paths) and no secrets (I.3).
pub fn render_unauthorized_notice(cmd: &ParsedCommand, reason: AuthzDenyReason) -> NoticeEvent {
    let why = match reason {
        AuthzDenyReason::NotControlRoom => "this room is not a control room",
        AuthzDenyReason::InsufficientPl => "insufficient power level",
        AuthzDenyReason::NotAllowlisted => "sender is not an authorized operator",
    };
    notice(format!(
        "Unauthorized control command rejected: !{} ({why}). This attempt was logged.",
        cmd.name.as_str()
    ))
}

/// Runtime dependencies the control room needs to answer commands.
pub trait ControlRoomDeps {
    /// I.11 authz config; commands outside it are rejected.
    fn authz(&self) -> &ControlRoomAuthz;
    fn get_health(&self) -> HealthReport;
    fn list_portals(&self) -> Vec<PortalRow>;
    /// Re-queue failed outbox entries; returns how many were re-queued.
    fn retry_failed(&self) -> usize;
    /// Optional login handler (M6 wires the real per-platform port). When it
    /// returns `None`, `!<platform> login` falls back to [`render_login_notice`].
    fn login(&self, platform: &str) -> Option<NoticeEvent> {
        let _ = platform;
        None
    }
    /// Optional hook invoked on an unauthorized attempt (I.11 reject+log+alert):
    /// the runtime uses it to log the sender MXID + command and bump the metric.
    fn on_unauthorized(
        &self,
        ctx: &ControlCommandContext,
        cmd: &ParsedCommand,
        reason: AuthzDenyReason,
    ) {
        let _ = (ctx, cmd, reason);
    }
}

/// Dispatch a control-room body to a `m.notice` response, or `None` when the body
/// is not a command. Every command is gated by the I.11 two-layer authz: an
/// unauthorized attempt returns the security notice (and fires `on_unauthorized`),
/// never the command's output.
pub fn handle_control_command(
    body: &str,
    ctx: &ControlCommandContext,
    deps: &dyn ControlRoomDeps,
) -> Option<NoticeEvent> {
    let cmd = parse_control_command(body)?;
    match authorize_control_command(ctx, &cmd, deps.authz()) {
        AuthzDecision::Deny { reason } => {
            deps.on_unauthorized(ctx, &cmd, reason);
            Some(render_unauthorized_notice(&cmd, reason))
        }
        AuthzDecision::Allow => Some(match cmd.name {
            ControlCommandName::Status => render_status_notice(&deps.get_health()),
            ControlCommandName::ListPortals => render_portals_notice(&deps.list_portals()),
            ControlCommandName::RetryFailed => render_retry_failed_notice(deps.retry_failed()),
            ControlCommandName::Login => {
                let platform = cmd.args.first().map(String::as_str).unwrap_or("unknown");
                deps.login(platform)
                    .unwrap_or_else(|| render_login_notice(platform, None))
            }
            ControlCommandName::Help => render_help_notice(),
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::health::HealthStatus;
    use crate::core::types::Platform;
    use crate::persist::store::PortalRow;
    use std::collections::BTreeMap;

    #[test]
    fn returns_none_for_non_commands() {
        assert!(parse_control_command("hello world").is_none());
        assert!(parse_control_command("").is_none());
        assert!(parse_control_command("!").is_none());
    }

    #[test]
    fn parses_verb_commands_with_args() {
        assert_eq!(
            parse_control_command("!status").unwrap(),
            ParsedCommand {
                name: ControlCommandName::Status,
                args: vec![],
                raw: "!status".to_string()
            }
        );
        assert_eq!(
            parse_control_command("  !retry-failed  ").unwrap(),
            ParsedCommand {
                name: ControlCommandName::RetryFailed,
                args: vec![],
                raw: "!retry-failed".to_string()
            }
        );
        assert_eq!(
            parse_control_command("!list-portals").unwrap().name,
            ControlCommandName::ListPortals
        );
    }

    #[test]
    fn parses_platform_login_form() {
        assert_eq!(
            parse_control_command("!wechat login").unwrap(),
            ParsedCommand {
                name: ControlCommandName::Login,
                args: vec!["wechat".to_string()],
                raw: "!wechat login".to_string()
            }
        );
        let dt = parse_control_command("!dingtalk login").unwrap();
        assert_eq!(dt.name, ControlCommandName::Login);
        assert_eq!(dt.args, vec!["dingtalk".to_string()]);
    }

    #[test]
    fn rejects_unknown_verbs_and_bad_login_platforms() {
        assert!(parse_control_command("!frobnicate").is_none());
        assert!(parse_control_command("!slack login").is_none());
    }

    struct Deps {
        authz: ControlRoomAuthz,
    }

    const CONTROL_ROOM: &str = "!control:example.com";
    const ADMIN: &str = "@op:example.com";

    fn test_deps() -> Deps {
        Deps {
            authz: ControlRoomAuthz {
                control_room_ids: vec![CONTROL_ROOM.to_string()],
                admins: vec![ADMIN.to_string()],
                min_pl_write: 50,
                min_pl_destructive: 100,
            },
        }
    }

    fn ctx() -> ControlCommandContext {
        ControlCommandContext {
            room_id: CONTROL_ROOM.to_string(),
            sender: ADMIN.to_string(),
            sender_pl: 100,
        }
    }

    impl ControlRoomDeps for Deps {
        fn authz(&self) -> &ControlRoomAuthz {
            &self.authz
        }
        fn get_health(&self) -> HealthReport {
            HealthReport {
                status: HealthStatus::Ok,
                http_status: 200,
                synapse: true,
                ffmpeg: true,
                adapters: {
                    let mut m = BTreeMap::new();
                    m.insert(
                        Platform::Dingtalk,
                        crate::core::health::AdapterHealth {
                            status: HealthStatus::Ok,
                            connected: true,
                            logged_out: false,
                            last_event_at: Some(1000),
                            last_error: None,
                            accounts: 1,
                            cursor_lag: None,
                            outbox_depth: None,
                            inflight_jobs: None,
                        },
                    );
                    m
                },
            }
        }
        fn list_portals(&self) -> Vec<PortalRow> {
            vec![PortalRow {
                platform: Platform::Dingtalk,
                remote_conversation_id: "cidXYZ".to_string(),
                matrix_room_id: "!room:example.com".to_string(),
                created_at: 1,
            }]
        }
        fn retry_failed(&self) -> usize {
            2
        }
    }

    #[test]
    fn handle_returns_none_for_non_commands() {
        assert!(handle_control_command("hi", &ctx(), &test_deps()).is_none());
    }

    #[test]
    fn all_feedback_is_m_notice() {
        for body in [
            "!status",
            "!list-portals",
            "!retry-failed",
            "!wechat login",
            "!help",
        ] {
            let out = handle_control_command(body, &ctx(), &test_deps()).unwrap();
            assert_eq!(out.msgtype, "m.notice");
            assert!(!out.body.is_empty());
        }
    }

    #[test]
    fn status_renders_overall_and_per_adapter_lines() {
        let out = render_status_notice(&test_deps().get_health());
        assert!(out.body.contains("status: ok (http 200)"));
        assert!(out.body.contains("synapse: true"));
        assert!(out.body.contains("dingtalk:"));
    }

    #[test]
    fn retry_failed_reports_count() {
        assert!(
            handle_control_command("!retry-failed", &ctx(), &test_deps())
                .unwrap()
                .body
                .contains('2')
        );
    }

    #[test]
    fn list_portals_lists_mapped_rooms() {
        let body = handle_control_command("!list-portals", &ctx(), &test_deps())
            .unwrap()
            .body;
        assert!(body.contains("cidXYZ"));
        assert!(body.contains("!room:example.com"));
    }

    #[test]
    fn command_tiers_are_read_or_write_only() {
        assert_eq!(
            command_tier(&parse_control_command("!status").unwrap()),
            CommandTier::Read
        );
        assert_eq!(
            command_tier(&parse_control_command("!help").unwrap()),
            CommandTier::Read
        );
        assert_eq!(
            command_tier(&parse_control_command("!list-portals").unwrap()),
            CommandTier::Read
        );
        assert_eq!(
            command_tier(&parse_control_command("!retry-failed").unwrap()),
            CommandTier::Write
        );
        assert_eq!(
            command_tier(&parse_control_command("!wecom login").unwrap()),
            CommandTier::Write
        );
    }

    #[test]
    fn default_authz_is_fail_closed() {
        let a = default_control_room_authz();
        assert!(a.control_room_ids.is_empty());
        assert!(a.admins.is_empty());
        assert_eq!(a.min_pl_write, 50);
        assert_eq!(a.min_pl_destructive, 100);
        let cmd = parse_control_command("!status").unwrap();
        assert_eq!(
            authorize_control_command(&ctx(), &cmd, &a),
            AuthzDecision::Deny {
                reason: AuthzDenyReason::NotControlRoom
            }
        );
    }

    #[test]
    fn deny_reasons_in_check_order() {
        let cmd = parse_control_command("!status").unwrap();
        let authz = test_deps().authz;
        // (1) wrong room
        let wrong_room = ControlCommandContext {
            room_id: "!other:example.com".to_string(),
            sender: ADMIN.to_string(),
            sender_pl: 100,
        };
        assert_eq!(
            authorize_control_command(&wrong_room, &cmd, &authz),
            AuthzDecision::Deny {
                reason: AuthzDenyReason::NotControlRoom
            }
        );
        // (2) insufficient PL
        let low_pl = ControlCommandContext {
            sender_pl: 10,
            ..ctx()
        };
        assert_eq!(
            authorize_control_command(&low_pl, &cmd, &authz),
            AuthzDecision::Deny {
                reason: AuthzDenyReason::InsufficientPl
            }
        );
        // (3) not allowlisted (high PL, unknown sender)
        let evil = ControlCommandContext {
            sender: "@evil:example.com".to_string(),
            ..ctx()
        };
        assert_eq!(
            authorize_control_command(&evil, &cmd, &authz),
            AuthzDecision::Deny {
                reason: AuthzDenyReason::NotAllowlisted
            }
        );
        // all layers pass
        assert_eq!(
            authorize_control_command(&ctx(), &cmd, &authz),
            AuthzDecision::Allow
        );
    }

    #[test]
    fn unauthorized_attempt_returns_security_notice_not_output() {
        struct Recording {
            authz: ControlRoomAuthz,
            hits: std::cell::RefCell<Vec<(String, String)>>,
        }
        impl ControlRoomDeps for Recording {
            fn authz(&self) -> &ControlRoomAuthz {
                &self.authz
            }
            fn get_health(&self) -> HealthReport {
                test_deps().get_health()
            }
            fn list_portals(&self) -> Vec<PortalRow> {
                vec![]
            }
            fn retry_failed(&self) -> usize {
                99
            }
            fn on_unauthorized(
                &self,
                ctx: &ControlCommandContext,
                cmd: &ParsedCommand,
                reason: AuthzDenyReason,
            ) {
                self.hits.borrow_mut().push((
                    ctx.sender.clone(),
                    format!("{}:{}", cmd.name.as_str(), reason.as_str()),
                ));
            }
        }
        let deps = Recording {
            authz: ControlRoomAuthz {
                control_room_ids: vec![CONTROL_ROOM.to_string()],
                admins: vec![ADMIN.to_string()],
                min_pl_write: 50,
                min_pl_destructive: 100,
            },
            hits: std::cell::RefCell::new(Vec::new()),
        };
        let evil = ControlCommandContext {
            sender: "@evil:example.com".to_string(),
            ..ctx()
        };
        let out = handle_control_command("!retry-failed", &evil, &deps).unwrap();
        assert_eq!(out.msgtype, "m.notice");
        assert!(out
            .body
            .contains("Unauthorized control command rejected: !retry-failed"));
        assert!(out.body.contains("sender is not an authorized operator"));
        assert!(out.body.contains("This attempt was logged."));
        assert_eq!(
            deps.hits.borrow().clone(),
            vec![(
                "@evil:example.com".to_string(),
                "retry-failed:not_allowlisted".to_string()
            )]
        );
    }

    #[test]
    fn login_uses_handler_when_provided() {
        struct WithLogin {
            authz: ControlRoomAuthz,
        }
        impl ControlRoomDeps for WithLogin {
            fn authz(&self) -> &ControlRoomAuthz {
                &self.authz
            }
            fn get_health(&self) -> HealthReport {
                test_deps().get_health()
            }
            fn list_portals(&self) -> Vec<PortalRow> {
                vec![]
            }
            fn retry_failed(&self) -> usize {
                0
            }
            fn login(&self, platform: &str) -> Option<NoticeEvent> {
                Some(notice(format!("login:{platform}")))
            }
        }
        let deps = WithLogin {
            authz: test_deps().authz,
        };
        let out = handle_control_command("!wecom login", &ctx(), &deps).unwrap();
        assert_eq!(out.body, "login:wecom");
    }
}
