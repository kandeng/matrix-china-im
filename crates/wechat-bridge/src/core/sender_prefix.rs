//! AMSS TEXT-3/TEXT-4 + DESIGN.md G.4: sender display-name resolution and
//! outbound prefixing. Mirrors `packages/core/src/sender-prefix.ts`.

use super::sanitize::{sanitize_remote_string, SanitizeOptions};

/// A room member's display-name state (`m.room.member`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RoomMemberState {
    pub mxid: String,
    pub display_name: Option<String>,
}

/// Prefixing configuration.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PrefixConfig {
    pub sender_prefix: bool,
    pub platform_lacks_attribution: bool,
    pub max_length: usize,
}

/// MXID localpart: `@dsh-movie-bot:dom` -> `dsh-movie-bot` (G.4 step 3).
pub fn localpart(mxid: &str) -> String {
    let without_at = mxid.strip_prefix('@').unwrap_or(mxid);
    match without_at.find(':') {
        Some(idx) => without_at[..idx].to_string(),
        None => without_at.to_string(),
    }
}

fn clean_name(raw: &str, max_length: usize) -> String {
    sanitize_remote_string(
        raw,
        &SanitizeOptions {
            max_length,
            guard_prefix: true,
            html_escape: false,
            empty_fallback: String::new(),
        },
    )
}

/// G.4 resolution order:
///   1. room `m.room.member` displayname  2. global profile displayname  3. MXID localpart.
///
/// `profile_display_name` is the injected step-2 result (`None` => unavailable).
pub fn resolve_sender_display_name(
    sender_mxid: &str,
    members: &[RoomMemberState],
    profile_display_name: Option<&str>,
    max_length: usize,
) -> String {
    if let Some(member) = members.iter().find(|m| m.mxid == sender_mxid) {
        let c = clean_name(member.display_name.as_deref().unwrap_or(""), max_length);
        if !c.is_empty() {
            return c;
        }
    }
    if let Some(profile) = profile_display_name {
        let c = clean_name(profile, max_length);
        if !c.is_empty() {
            return c;
        }
    }
    let lp = localpart(sender_mxid);
    let c = clean_name(&lp, max_length);
    if !c.is_empty() {
        c
    } else {
        lp
    }
}

/// TEXT-4: `[displayName]: body` when prefixing applies; `displayName` is
/// guard-sanitized (SANITIZE-6).
pub fn format_outbound(
    body: &str,
    display_name: &str,
    is_group: bool,
    cfg: &PrefixConfig,
) -> String {
    if cfg.sender_prefix && (is_group || cfg.platform_lacks_attribution) {
        let safe = sanitize_remote_string(
            display_name,
            &SanitizeOptions {
                max_length: cfg.max_length,
                guard_prefix: true,
                html_escape: false,
                empty_fallback: "?".to_string(),
            },
        );
        return format!("[{safe}]: {body}");
    }
    body.to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn localpart_strips_domain() {
        assert_eq!(localpart("@dsh-movie-bot:dom"), "dsh-movie-bot");
        assert_eq!(localpart("plain"), "plain");
    }

    #[test]
    fn group_prefix_and_spoof_guard() {
        let cfg = PrefixConfig {
            sender_prefix: true,
            platform_lacks_attribution: false,
            max_length: 100,
        };
        let members = [RoomMemberState {
            mxid: "@alice:dom".into(),
            display_name: Some("Alice".into()),
        }];
        let name = resolve_sender_display_name("@alice:dom", &members, None, 100);
        assert_eq!(format_outbound("hi", &name, true, &cfg), "[Alice]: hi");

        let eve = [RoomMemberState {
            mxid: "@eve:dom".into(),
            display_name: Some("[evil]: x".into()),
        }];
        let ename = resolve_sender_display_name("@eve:dom", &eve, None, 100);
        assert_eq!(format_outbound("hi", &ename, true, &cfg), "[evil: x]: hi");
    }
}
