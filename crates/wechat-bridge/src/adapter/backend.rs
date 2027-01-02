//! The `WechatBackend` port (design.md D.3.1) — the seam that isolates the
//! embedded `wechat-hub` backend inside `crates/wechat-bridge/src/adapter/`.
//!
//! `wechat-hub` is UNPUBLISHED (docs/build/wechat-crates-pins.md), so the real backend
//! binding is deferred; everything downstream codes against this port, which the
//! synthetic [`super::fake_backend::FakeWechatBackend`] satisfies for the offline
//! suite (hermetic, no network, no live WeChat) and an optional feature-gated
//! loopback-HTTP daemon client would satisfy in production.
//!
//! The port mirrors the D.3.1 concern table: an in-process event/status stream
//! (`poll_events`), QR-login surfacing (`request_login` → [`QrEvent`]), logout/kick
//! → [`BackendStatusEvent`], and outbound `send`. Inbound messages arrive RAW
//! ([`BackendMessage`]) and are normalized to `InboundMessage` at the D.2.1 seam
//! (`super::normalize`), never inside the backend.

use async_trait::async_trait;

use crate::core::types::{AdapterCapabilities, AdapterStatus, OutboundMessage, SendResult};

/// Errors surfaced by a [`WechatBackend`] operation.
#[derive(Debug, thiserror::Error)]
pub enum BackendError {
    #[error("backend not connected")]
    NotConnected,
    #[error("login required (no active session)")]
    LoginRequired,
    #[error("send failed: {0}")]
    Send(String),
    #[error("backend io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("{0}")]
    Other(String),
}

/// Convenience alias for [`WechatBackend`] results.
pub type BackendResult<T> = Result<T, BackendError>;

/// A raw media attachment as delivered by the WeChat protocol layer (pre-MXC).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BackendMedia {
    pub mime_type: String,
    pub filename: String,
    pub data: Vec<u8>,
}

/// A RAW inbound WeChat message (pre-normalization). Field names follow the
/// WeChat protocol shape; `super::normalize` maps this to `InboundMessage`
/// (sanitizing names, deriving `is_group`, resolving the timestamp per TS-2).
#[derive(Debug, Clone, PartialEq)]
pub struct BackendMessage {
    /// WeChat conversation id: a `wxid_*` (DM) or `NNNN@chatroom` (group).
    pub conversation_id: String,
    /// Optional remote-supplied conversation name (sanitized at ingress).
    pub conversation_name: Option<String>,
    /// Remote conversation-type hint (never trusted alone — ID-3 derives group).
    pub conversation_type: Option<String>,
    pub sender_id: String,
    pub sender_name: Option<String>,
    pub sender_avatar_url: Option<String>,
    pub message_id: String,
    /// Remote `createdAt` in ms (may be absent/non-finite → TS-2 local fallback).
    pub created_at: Option<f64>,
    pub text: Option<String>,
    pub reply_to_message_id: Option<String>,
    /// Whether the group message @-mentions the bridge account (GA-2).
    pub mentions_self: bool,
    /// Whether the quoted/replied message @-mentions the bridge account (QUOTE-4).
    pub quote_to_self: bool,
    pub media: Vec<BackendMedia>,
}

/// A QR-login lifecycle event (D.3.1 ephemeral, single-use).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum QrEvent {
    /// A fresh QR PNG is available: surface it, write `qr-login.png` (0600), TTL.
    Generated { png: Vec<u8>, expires_in_ms: i64 },
    /// The QR was scanned — delete the PNG immediately.
    Scanned,
    /// Login succeeded — delete the PNG; the session is now connected.
    LoginSuccess { account_id: String },
    /// Login failed or the QR expired — delete the PNG.
    Failed { reason: String },
}

/// A connection/session status change (incl. logout/kick, D.3.1).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BackendStatusEvent {
    pub connected: bool,
    pub accounts: i64,
    /// True on a logout/kick event → surfaced as an `AdapterStatus` + alert.
    pub logged_out: bool,
}

/// One event from the backend's in-process stream.
///
/// `BackendMessage` is intentionally inline (not boxed): events are drained in
/// small batches and consumed by value at the D.2.1 normalization seam, so the
/// larger enum size is preferred over an extra heap allocation per message.
#[allow(clippy::large_enum_variant)]
#[derive(Debug, Clone, PartialEq)]
pub enum BackendEvent {
    Message(BackendMessage),
    Qr(QrEvent),
    Status(BackendStatusEvent),
}

/// The WeChat backend seam (D.3.1). Implementations: the synthetic
/// [`super::fake_backend::FakeWechatBackend`] (tests) and, later, the embedded
/// `wechat-hub` / loopback-daemon client (production).
#[async_trait]
pub trait WechatBackend: Send + Sync {
    /// Static capabilities (group/media/replies/cards/maxMediaBytes/transport).
    fn capabilities(&self) -> AdapterCapabilities;

    /// Start the backend: connect and resume any persisted session.
    async fn start(&self) -> BackendResult<()>;

    /// Stop the backend cleanly (flush + disconnect).
    async fn stop(&self) -> BackendResult<()>;

    /// Request a QR login. The backend responds by emitting [`QrEvent::Generated`]
    /// on the event stream; the adapter owns the PNG lifecycle (`super::qr`).
    async fn request_login(&self) -> BackendResult<()>;

    /// Drain the next batch of pending stream events (non-blocking pull). The
    /// embedded backend adapts its push stream into this pull; the fake scripts it.
    async fn poll_events(&self) -> BackendResult<Vec<BackendEvent>>;

    /// Send a normalized outbound message; returns the platform [`SendResult`]
    /// (its `remote_message_id` feeds the outbound-echo dedup, G.2 step 8).
    async fn send(&self, out: &OutboundMessage) -> BackendResult<SendResult>;

    /// The current liveness snapshot (D.3.1 logout/kick → `AdapterStatus`).
    async fn status(&self) -> AdapterStatus;
}
