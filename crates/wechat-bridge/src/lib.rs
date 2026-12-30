//! matrix-china-wechat: personal-WeChat Matrix bridge (Rust). EXPERIMENTAL.
//!
//! Personal WeChat has no official API; it is permanently gated behind
//! `allow_personal_wechat` (off) with no live-WeChat testing. The `core` module
//! is a native Rust projection of the shared AMSS core (`packages/core`); it
//! asserts the SAME golden conformance fixtures as the TypeScript core so the
//! two implementations stay behaviourally identical (DESIGN.md M.1, acceptance #9).

pub mod core;
