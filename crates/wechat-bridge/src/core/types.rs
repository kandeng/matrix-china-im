//! Typed contracts (design.md Part F). A native projection of `packages/core/src/types.ts`.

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

/// Result of an outbound send (design.md Part F `SendResult`, AMSS ERR-1).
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

/// Transport flavour of an adapter connection (`AdapterCapabilities.transport`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Transport {
    Stream,
    Websocket,
}

/// Per-platform adapter capabilities (design.md Part F `AdapterCapabilities`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdapterCapabilities {
    pub group: bool,
    pub media: bool,
    pub replies: bool,
    pub cards: bool,
    pub max_media_bytes: u64,
    pub transport: Transport,
}

/// Media bytes (design.md F.1). The TS `Uint8Array`/`Buffer` maps to `Vec<u8>`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaAttachment {
    pub mime_type: String,
    pub filename: String,
    pub data: Vec<u8>,
}

/// A normalized inbound remote message (design.md Part F `InboundMessage`, AMSS).
/// Produced by the adapter's ingress normalization (D.2.1 seam) so every
/// downstream consumer sees sanitized, validated fields.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InboundMessage {
    pub platform: Platform,
    pub remote_conversation_id: String,
    pub conversation_name: String,
    pub is_group: bool,
    pub remote_sender_id: String,
    pub sender_name: String,
    pub remote_message_id: String,
    /// ms since epoch UTC (AMSS TS-1).
    pub timestamp: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub media: Option<Vec<MediaAttachment>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reply_to_remote_message_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sender_avatar_url: Option<String>,
}

/// An outbound message to deliver to the remote platform (`OutboundMessage`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutboundMessage {
    pub platform: Platform,
    pub remote_conversation_id: String,
    pub sender_display_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub media: Option<Vec<MediaAttachment>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reply_to_remote_message_id: Option<String>,
}

/// Adapter liveness snapshot (`AdapterStatus`) surfaced via `getStatus()` /
/// `/health` / control-room `!status`. Maps backend logout/kick events (D.3.1).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdapterStatus {
    pub connected: bool,
    pub accounts: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_event_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
}

impl AdapterStatus {
    /// A disconnected status with no accounts.
    pub fn disconnected() -> Self {
        Self {
            connected: false,
            accounts: 0,
            last_event_at: None,
            last_error: None,
        }
    }
}
