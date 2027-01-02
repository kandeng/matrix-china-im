//! Bridge-local admission policy (design.md G.1 step 3 — the operator's DM/group
//! allow-lists and on/off switches).
//!
//! This is the *bridge-config* layer, deliberately kept separate from the generic
//! AMSS mention gate ([`crate::core::group_admission`], GA-*): `passes_policy`
//! applies only the operator's allow-lists and enable/disable switches, exactly
//! mirroring `passesPolicy` in `packages/wecom/src/adapter.ts`. It is pure and
//! hermetic (no backend, no store, no clock).

use serde::{Deserialize, Serialize};

use crate::core::types::InboundMessage;

/// A policy switch for one conversation class (DM or group).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum PolicyMode {
    /// Admit every conversation of this class.
    #[default]
    All,
    /// Admit only conversations on the corresponding allow-list.
    Allowlist,
    /// Admit nothing of this class.
    Disabled,
}

/// The operator's bridge-local policy (the `*_policy` / `allow_from` knobs).
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct PolicyConfig {
    /// DM policy switch (`dm_policy`).
    pub dm_policy: PolicyMode,
    /// Group policy switch (`group_policy`).
    pub group_policy: PolicyMode,
    /// DM allow-list of `remote_sender_id`s (`allow_from`).
    pub allow_from: Vec<String>,
    /// Group allow-list of `remote_conversation_id`s (`group_allow_from`).
    pub group_allow_from: Vec<String>,
}

/// The policy verdict for one normalized inbound message.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PolicyDecision {
    /// The message passes the operator's allow-lists/switches.
    Admit,
    /// Dropped by the DM/group switch (`disabled`).
    DenyDisabled,
    /// Dropped because the sender/conversation is not on the allow-list.
    DenyNotAllowlisted,
}

impl PolicyDecision {
    /// True when the message is admitted.
    pub fn admitted(&self) -> bool {
        matches!(self, PolicyDecision::Admit)
    }
}

/// Apply the bridge-local policy to a normalized [`InboundMessage`].
///
/// Mirrors `passesPolicy`: for a group, honour `group_policy` (+ `group_allow_from`
/// on `remote_conversation_id`); for a DM, honour `dm_policy` (+ `allow_from` on
/// `remote_sender_id`). The AMSS mention gate runs separately, AFTER this.
pub fn resolve_policy(msg: &InboundMessage, cfg: &PolicyConfig) -> PolicyDecision {
    if msg.is_group {
        match cfg.group_policy {
            PolicyMode::Disabled => return PolicyDecision::DenyDisabled,
            PolicyMode::Allowlist => {
                if !cfg
                    .group_allow_from
                    .iter()
                    .any(|c| c == &msg.remote_conversation_id)
                {
                    return PolicyDecision::DenyNotAllowlisted;
                }
            }
            PolicyMode::All => {}
        }
        return PolicyDecision::Admit;
    }
    match cfg.dm_policy {
        PolicyMode::Disabled => return PolicyDecision::DenyDisabled,
        PolicyMode::Allowlist => {
            if !cfg.allow_from.iter().any(|c| c == &msg.remote_sender_id) {
                return PolicyDecision::DenyNotAllowlisted;
            }
        }
        PolicyMode::All => {}
    }
    PolicyDecision::Admit
}

/// Convenience boolean form (mirrors the TS `passesPolicy` return).
pub fn passes_policy(msg: &InboundMessage, cfg: &PolicyConfig) -> bool {
    resolve_policy(msg, cfg).admitted()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::types::Platform;

    fn msg(is_group: bool, conv: &str, sender: &str) -> InboundMessage {
        InboundMessage {
            platform: Platform::WechatPersonal,
            remote_conversation_id: conv.to_string(),
            conversation_name: conv.to_string(),
            is_group,
            remote_sender_id: sender.to_string(),
            sender_name: sender.to_string(),
            remote_message_id: "m1".to_string(),
            timestamp: 0,
            text: Some("hi".to_string()),
            media: None,
            reply_to_remote_message_id: None,
            sender_avatar_url: None,
        }
    }

    #[test]
    fn default_admits_everything() {
        let cfg = PolicyConfig::default();
        assert!(passes_policy(&msg(false, "wxid_a", "wxid_a"), &cfg));
        assert!(passes_policy(&msg(true, "1@chatroom", "wxid_b"), &cfg));
    }

    #[test]
    fn disabled_switches_deny() {
        let dm_off = PolicyConfig {
            dm_policy: PolicyMode::Disabled,
            ..Default::default()
        };
        assert_eq!(
            resolve_policy(&msg(false, "wxid_a", "wxid_a"), &dm_off),
            PolicyDecision::DenyDisabled
        );
        let grp_off = PolicyConfig {
            group_policy: PolicyMode::Disabled,
            ..Default::default()
        };
        assert_eq!(
            resolve_policy(&msg(true, "1@chatroom", "wxid_b"), &grp_off),
            PolicyDecision::DenyDisabled
        );
    }

    #[test]
    fn allowlist_dm_uses_sender_id() {
        let cfg = PolicyConfig {
            dm_policy: PolicyMode::Allowlist,
            allow_from: vec!["wxid_ok".to_string()],
            ..Default::default()
        };
        assert!(passes_policy(&msg(false, "wxid_ok", "wxid_ok"), &cfg));
        assert_eq!(
            resolve_policy(&msg(false, "wxid_no", "wxid_no"), &cfg),
            PolicyDecision::DenyNotAllowlisted
        );
    }

    #[test]
    fn allowlist_group_uses_conversation_id() {
        let cfg = PolicyConfig {
            group_policy: PolicyMode::Allowlist,
            group_allow_from: vec!["1@chatroom".to_string()],
            ..Default::default()
        };
        assert!(passes_policy(&msg(true, "1@chatroom", "wxid_b"), &cfg));
        assert_eq!(
            resolve_policy(&msg(true, "2@chatroom", "wxid_b"), &cfg),
            PolicyDecision::DenyNotAllowlisted
        );
    }
}
