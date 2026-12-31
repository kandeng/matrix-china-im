//! Native Rust projection of the shared AMSS core (`packages/core`).
//!
//! Every function here is pure and deterministic and mirrors its TypeScript
//! twin exactly. Behavioural parity is enforced by `tests/conformance.rs`, which
//! asserts the SAME golden JSON fixtures under
//! `packages/core/test/fixtures/{ids,timestamps,sanitize,group-admission,sender-prefix,pacing,media,media-failure,card,backfill,notice,portal-state}/*.json`.

pub mod card;
pub mod consumer_semantics;
pub mod control_room;
pub mod group_admission;
pub mod health;
pub mod ids;
pub mod media;
pub mod media_failure;
pub mod membership;
pub mod metrics;
pub mod operator_config;
pub mod pacing;
pub mod pid_file;
pub mod provisioning;
pub mod registration;
pub mod relates;
pub mod sanitize;
pub mod sender_prefix;
pub mod timestamps;
pub mod types;
