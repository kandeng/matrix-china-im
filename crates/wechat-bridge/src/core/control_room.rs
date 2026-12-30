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

/// Runtime dependencies the control room needs to answer commands.
pub trait ControlRoomDeps {
    fn get_health(&self) -> HealthReport;
    fn list_portals(&self) -> Vec<PortalRow>;
    /// Re-queue failed outbox entries; returns how many were re-queued.
    fn retry_failed(&self) -> usize;
}

/// Dispatch a control-room body to a `m.notice` response, or `None` when the body
/// is not a command.
pub fn handle_control_command(body: &str, deps: &dyn ControlRoomDeps) -> Option<NoticeEvent> {
    let cmd = parse_control_command(body)?;
    Some(match cmd.name {
        ControlCommandName::Status => render_status_notice(&deps.get_health()),
        ControlCommandName::ListPortals => render_portals_notice(&deps.list_portals()),
        ControlCommandName::RetryFailed => render_retry_failed_notice(deps.retry_failed()),
        ControlCommandName::Login => render_login_notice(
            cmd.args.first().map(|s| s.as_str()).unwrap_or("unknown"),
            None,
        ),
        ControlCommandName::Help => render_help_notice(),
    })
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

    struct Deps;
    impl ControlRoomDeps for Deps {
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
        assert!(handle_control_command("hi", &Deps).is_none());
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
            let out = handle_control_command(body, &Deps).unwrap();
            assert_eq!(out.msgtype, "m.notice");
            assert!(!out.body.is_empty());
        }
    }

    #[test]
    fn status_renders_overall_and_per_adapter_lines() {
        let out = render_status_notice(&Deps.get_health());
        assert!(out.body.contains("status: ok (http 200)"));
        assert!(out.body.contains("synapse: true"));
        assert!(out.body.contains("dingtalk:"));
    }

    #[test]
    fn retry_failed_reports_count() {
        assert!(handle_control_command("!retry-failed", &Deps)
            .unwrap()
            .body
            .contains('2'));
    }

    #[test]
    fn list_portals_lists_mapped_rooms() {
        let body = handle_control_command("!list-portals", &Deps).unwrap().body;
        assert!(body.contains("cidXYZ"));
        assert!(body.contains("!room:example.com"));
    }
}
