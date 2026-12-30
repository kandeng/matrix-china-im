//! matrix-china-wechat: personal-WeChat Matrix bridge (Rust). EXPERIMENTAL.
//!
//! Personal WeChat has no official API; it is permanently gated behind
//! `allow_personal_wechat` (off) with no live-WeChat testing. The `core` module
//! is a native Rust projection of the shared AMSS core (`packages/core`); it
//! asserts the SAME golden conformance fixtures as the TypeScript core so the
//! two implementations stay behaviourally identical (DESIGN.md M.1, acceptance #9).
//!
//! The `persist` module is the durable Part H layer (SQLite mapping store, two-layer
//! dedup + txnId LRU, FIFO outbox, replay-safe custody journal), mirroring the
//! TypeScript persistence modules and asserted by `tests/persist.rs`.
//!
//! The `matrix` module is the Part E application-service layer: the hand-rolled
//! axum `PUT /_matrix/app/v1/transactions/{txnId}` receiver (E.1 fallback, since
//! `matrix-sdk-appservice` is UNPUBLISHED), the injectable `MatrixClient` port +
//! offline fake, and the media (MXC + ffmpeg) helpers.
//!
//! The `adapter` module is the Part D WeChat backend seam (D.2.1/D.3.1): the
//! injectable `WechatBackend` port + synthetic fake (since `wechat-hub` is
//! UNPUBLISHED), inbound normalization to `InboundMessage`, the 15-minute catch-up
//! window, the ephemeral QR-login PNG lifecycle, and the media-cache janitor.
//!
//! The `config` module loads the operator's environment and FAILS CLOSED
//! (`EX_CONFIG` = 78) on a bad/under-specified config; personal-WeChat stays gated
//! behind `allow_personal_wechat` (off).

pub mod adapter;
pub mod config;
pub mod core;
pub mod matrix;
pub mod persist;
