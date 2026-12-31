//! The Matrix application-service layer (DESIGN.md Part E, E.1 fallback).
//!
//! `matrix-sdk-appservice` is UNPUBLISHED, so this module hand-rolls the minimal
//! appservice surface over `axum` plus an injectable [`client::MatrixClient`] port:
//!
//! - [`events`]  — minimal transaction/event wire types (no `ruma`).
//! - [`media`]   — `mxc://` parse/validate, F.3 error codes, ffmpeg arg builder (I.4).
//! - [`client`]  — the dyn-erased Matrix client seam + a hermetic recording fake.
//! - [`live_client`] — the Synapse-backed [`MatrixClient`] over a `matrix-sdk`
//!   Client backbone (M5, D.3.1 option A): AS `as_token` + `?user_id=` ghost
//!   impersonation on raw CS-API calls, with retry/backoff on transient failures.
//! - [`receiver`]— `PUT /_matrix/app/v1/transactions/{txnId}`: verify `hs_token`,
//!   dedup `txnId`, G.2 outbound filter + loop/echo guard, dispatch.
//!
//! [`live_client::LiveMatrixClient`] is the real homeserver implementation behind
//! the [`client::MatrixClient`] port; the offline suite exercises it against a
//! local `axum` stub homeserver (no Synapse, no network egress).

pub mod client;
pub mod events;
pub mod live_client;
pub mod media;
pub mod receiver;

pub use client::{
    FakeMatrixClient, MatrixClient, MatrixError, MatrixResult, MemberState, Membership,
};
pub use events::{AppserviceTransaction, MatrixEvent};
pub use live_client::LiveMatrixClient;
pub use media::{is_valid_mxc, parse_mxc, MediaErrorCode, MxcUri, TranscodeTarget};
pub use receiver::{
    is_own_sender, localpart, process_transaction, router, ControlRoomSink, HealthProvider,
    MetricsProvider, OutboundHandler, Receiver, ReceiverConfig, RejectReason, TransactionReport,
};
