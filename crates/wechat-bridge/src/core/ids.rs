//! AMSS ID-* : deterministic identity / room derivation. Mirrors `packages/core/src/ids.ts`.

use super::types::Platform;

/// Per-platform MXID/alias prefix (ID-1/ID-2).
pub fn platform_prefix(platform: Platform) -> &'static str {
    match platform {
        Platform::WechatPersonal => "wx",
        Platform::Wecom => "wc",
        Platform::Dingtalk => "dt",
    }
}

/// Localpart-safe deterministic slug: keep `[a-z0-9._=-]`, everything else -> `_`.
pub fn slug(raw: &str) -> String {
    let lowered = raw.to_lowercase();
    let mut out = String::with_capacity(lowered.len());
    for ch in lowered.chars() {
        let keep =
            ch.is_ascii_lowercase() || ch.is_ascii_digit() || matches!(ch, '.' | '_' | '=' | '-');
        out.push(if keep { ch } else { '_' });
    }
    if out.is_empty() {
        "_".to_string()
    } else {
        out
    }
}

/// ID-1: deterministic ghost localpart from `(platform, remoteUserId)`.
pub fn ghost_localpart(platform: Platform, remote_user_id: &str) -> String {
    format!("{}_{}", platform_prefix(platform), slug(remote_user_id))
}

/// ID-1: deterministic ghost MXID in the bridge's reserved namespace.
pub fn ghost_mxid(platform: Platform, remote_user_id: &str, homeserver: &str) -> String {
    format!(
        "@{}:{}",
        ghost_localpart(platform, remote_user_id),
        homeserver
    )
}

/// ID-2: deterministic portal room alias from `(platform, remoteConversationId)`.
pub fn portal_alias(platform: Platform, remote_conversation_id: &str, homeserver: &str) -> String {
    format!(
        "#{}_{}:{}",
        platform_prefix(platform),
        slug(remote_conversation_id),
        homeserver
    )
}

/// ID-3: per-platform group derivation (never trust a remote boolean).
pub fn derive_is_group(
    platform: Platform,
    remote_conversation_id: &str,
    conversation_type: Option<&str>,
) -> bool {
    match platform {
        // "1"=DM, "2"=group
        Platform::Dingtalk => conversation_type == Some("2"),
        Platform::WechatPersonal => remote_conversation_id.ends_with("@chatroom"),
        Platform::Wecom => conversation_type == Some("group"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slug_replaces_disallowed_and_never_empty() {
        assert_eq!(slug("WXid_ABC-1.2=x"), "wxid_abc-1.2=x");
        assert_eq!(slug("\u{1f600}"), "_");
        assert_eq!(slug(""), "_");
    }

    #[test]
    fn ghost_and_alias_are_deterministic() {
        assert_eq!(
            ghost_mxid(Platform::WechatPersonal, "wxid_abc", "localhost"),
            "@wx_wxid_abc:localhost"
        );
        assert_eq!(
            portal_alias(Platform::WechatPersonal, "12345@chatroom", "localhost"),
            "#wx_12345_chatroom:localhost"
        );
    }
}
