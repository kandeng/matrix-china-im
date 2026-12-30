//! Typed contracts (DESIGN.md Part F). A native projection of `packages/core/src/types.ts`.

use serde::{Deserialize, Serialize};

/// The bridged chat platform.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub enum Platform {
    #[serde(rename = "wechat_personal")]
    WechatPersonal,
    #[serde(rename = "wecom")]
    Wecom,
    #[serde(rename = "dingtalk")]
    Dingtalk,
}

/// Group admission mode (AMSS GA-*).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum GroupMode {
    #[serde(rename = "all")]
    All,
    #[serde(rename = "mention-only")]
    MentionOnly,
}

impl Platform {
    /// The stable wire/SQL string for the platform (matches the serde rename and
    /// the TypeScript `Platform` union). Used as the `platform` TEXT column key.
    pub fn as_str(self) -> &'static str {
        match self {
            Platform::WechatPersonal => "wechat_personal",
            Platform::Wecom => "wecom",
            Platform::Dingtalk => "dingtalk",
        }
    }

    /// Parse the wire/SQL string back into a [`Platform`].
    pub fn parse(value: &str) -> Option<Platform> {
        match value {
            "wechat_personal" => Some(Platform::WechatPersonal),
            "wecom" => Some(Platform::Wecom),
            "dingtalk" => Some(Platform::Dingtalk),
            _ => None,
        }
    }
}

/// Result of an outbound send (DESIGN.md Part F `SendResult`, AMSS ERR-1).
///
/// `retriable` drives the outbox retry/backoff decision; `error_code` carries the
/// fixed error taxonomy. Mirrors `packages/core/src/types.ts` `SendResult`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SendResult {
    pub ok: bool,
    pub retriable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remote_message_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
}

impl SendResult {
    /// A successful, non-retriable send (optionally carrying the remote id).
    pub fn ok(remote_message_id: Option<String>) -> Self {
        Self {
            ok: true,
            retriable: false,
            remote_message_id,
            error_code: None,
        }
    }

    /// A failed send; `retriable` selects outbox retry vs terminal drop.
    pub fn err(retriable: bool, error_code: impl Into<String>) -> Self {
        Self {
            ok: false,
            retriable,
            remote_message_id: None,
            error_code: Some(error_code.into()),
        }
    }
}
