//! The WeChat adapter layer (DESIGN.md Part D — D.2.1 / D.3.1).
//!
//! This is the "wrap-at-the-seam" boundary between the (UNPUBLISHED) embedded
//! `wechat-hub` backend and the bridge's Matrix-facing logic:
//!
//! - [`backend`] — the injectable [`backend::WechatBackend`] port (D.3.1) and the
//!   RAW backend event/message types it emits.
//! - [`fake_backend`] — the synthetic [`fake_backend::FakeWechatBackend`] that
//!   satisfies the port for the offline suite (no live WeChat, no network).
//! - [`normalize`] — the D.2.1 seam mapping a RAW [`backend::BackendMessage`] into
//!   a validated `core::types::InboundMessage` (sanitize / derive-is_group / TS-2).
//! - [`catchup`] — the 15-minute catch-up window and `origin: live|catchup` tagging
//!   (TS-3 / TS-4), re-implemented in pure Rust.
//! - [`qr`] — the ephemeral, single-use QR-login PNG lifecycle (0600/0700, TTL
//!   janitor, delete-on-scan).
//! - [`media_cache`] — the bounded, identity-gated `media-cache/` eviction janitor.
//!
//! All planning/decision logic (`normalize_inbound`, `decide_catchup`,
//! `plan_eviction`) is pure and hermetic; the file-touching code (`qr`,
//! `media_cache::run`) is a thin wrapper exercised with `tempfile`.

pub mod backend;
pub mod catchup;
pub mod fake_backend;
pub mod media_cache;
pub mod normalize;
pub mod qr;

pub use backend::{
    BackendError, BackendEvent, BackendMedia, BackendMessage, BackendResult, BackendStatusEvent,
    QrEvent, WechatBackend,
};
pub use catchup::{catchup_cursor_ms, decide_catchup, CatchupDecision, EventOrigin};
pub use fake_backend::{FakeWechatBackend, FAKE_QR_PNG, FAKE_QR_TTL_MS};
pub use media_cache::{
    CacheEntry, EvictionReport, MediaCacheConfig, MediaCacheJanitor, DEFAULT_MEDIA_CACHE_CONFIG,
};
pub use normalize::{normalize_inbound, NORMALIZE_NAME_MAX};
pub use qr::{QrAction, QrConfig, QrLoginStore, QrState, DEFAULT_QR_CONFIG};
