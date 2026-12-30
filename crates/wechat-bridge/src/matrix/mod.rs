//! The Matrix application-service layer (DESIGN.md Part E, E.1 fallback).
//!
//! `matrix-sdk-appservice` is UNPUBLISHED, so this module hand-rolls the minimal
//! appservice surface over `axum` plus an injectable [`client::MatrixClient`] port:
//!
//! - [`events`]  — minimal transaction/event wire types (no `ruma`).
//! - [`media`]   — `mxc://` parse/validate, F.3 error codes, ffmpeg arg builder (I.4).
//! - [`client`]  — the dyn-erased Matrix client seam + a hermetic recording fake.
//! - [`receiver`]— `PUT /_matrix/app/v1/transactions/{txnId}`: verify `hs_token`,
//!   dedup `txnId`, G.2 outbound filter + loop/echo guard, dispatch.
//!
//! The real `matrix-sdk`-backed client implementation lands in Batch E behind the
//! [`client::MatrixClient`] port; nothing here touches the network in tests.

pub mod client;
pub mod events;
pub mod media;
pub mod receiver;

pub use client::{
    FakeMatrixClient, MatrixClient, MatrixError, MatrixResult, MemberState, Membership,
};
pub use events::{AppserviceTransaction, MatrixEvent};
pub use media::{is_valid_mxc, parse_mxc, MediaErrorCode, MxcUri, TranscodeTarget};
pub use receiver::{
    is_own_sender, localpart, process_transaction, router, OutboundHandler, Receiver,
    ReceiverConfig, RejectReason, TransactionReport,
};
