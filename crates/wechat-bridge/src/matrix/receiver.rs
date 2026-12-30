//! The axum appservice transaction receiver (DESIGN.md E.1 escape hatch).
//!
//! `matrix-sdk-appservice` is UNPUBLISHED, so `PUT /_matrix/app/v1/transactions/{txnId}`
//! is hand-rolled (~200 lines): verify `hs_token`, dedup `txnId` (the in-process
//! LRU from Part H.4), deserialize the (minimal) events, apply the G.2 outbound
//! filter + loop/echo guard, and dispatch admitted events to an [`OutboundHandler`].
//!
//! The core is the pure [`process_transaction`] — hermetically unit-tested with an
//! in-memory store and a recording handler — wrapped by a thin [`router`] for the
//! real HTTP surface.

use std::sync::{Arc, Mutex};

use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::put;
use axum::{Json, Router};
use serde::Deserialize;

use crate::core::ids::platform_prefix;
use crate::core::registration::as_bot_mxid;
use crate::core::types::Platform;
use crate::persist::dedup::TxnDeduper;
use crate::persist::store::{MappingStore, PortalRow};

use super::events::{AppserviceTransaction, MatrixEvent};

/// Static receiver configuration (registration identity + hs_token).
#[derive(Debug, Clone)]
pub struct ReceiverConfig {
    /// The `hs_token` Synapse presents as `?access_token=` OR via the
    /// `Authorization: Bearer` header (MSC2684; E.1 verify).
    pub hs_token: String,
    /// This bridge's platform (drives the ghost-namespace echo guard).
    pub platform: Platform,
    /// The homeserver domain (to compute the AS-bot MXID for the echo guard).
    pub homeserver: String,
}

/// Why a whole transaction was rejected before dispatch.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RejectReason {
    /// `hs_token` mismatch → 403.
    BadToken,
    /// `txnId` already processed → idempotent 200, no re-dispatch (Part H.4).
    DuplicateTxn,
}

/// Outcome of processing one transaction.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct TransactionReport {
    /// Events admitted (bridged `m.room.message` from a non-own sender).
    pub admitted: usize,
    /// Events skipped by the filter/echo guard/unbridged-room rule.
    pub skipped: usize,
    /// Set when the whole transaction was rejected (no dispatch happened).
    pub rejected: Option<RejectReason>,
}

/// The sink for admitted outbound events (the Batch-E adapter implements this to
/// enqueue into the per-conversation FIFO outbox, G.2 step 7).
pub trait OutboundHandler: Send + Sync {
    fn handle(&self, portal: &PortalRow, event: &MatrixEvent);
}

/// Extract the localpart from an `@local:domain` MXID.
pub fn localpart(mxid: &str) -> Option<&str> {
    let rest = mxid.strip_prefix('@')?;
    let (local, _domain) = rest.split_once(':')?;
    if local.is_empty() {
        None
    } else {
        Some(local)
    }
}

/// G.2 step 2 echo/loop guard: is `sender` one of the bridge's OWN identities —
/// its AS bot, or a ghost inside its reserved namespace (`@<prefix>_...`)? The
/// DSH-Movie bot and human operators are NOT own senders and are forwarded.
pub fn is_own_sender(sender: &str, cfg: &ReceiverConfig) -> bool {
    if sender == as_bot_mxid(cfg.platform, &cfg.homeserver) {
        return true;
    }
    match localpart(sender) {
        Some(lp) => lp.starts_with(&format!("{}_", platform_prefix(cfg.platform))),
        None => false,
    }
}

/// The pure transaction pipeline. Verifies the token, dedups the txn id, then
/// filters + resolves + dispatches each event. Never touches the network.
pub fn process_transaction<H>(
    cfg: &ReceiverConfig,
    txn_id: &str,
    access_token: &str,
    body: &AppserviceTransaction,
    store: &dyn MappingStore,
    dedup: &mut TxnDeduper,
    handler: &H,
) -> TransactionReport
where
    H: OutboundHandler + ?Sized,
{
    // 1. hs_token verify (constant-ish compare; a mismatch is a hard reject).
    if access_token != cfg.hs_token {
        return TransactionReport {
            rejected: Some(RejectReason::BadToken),
            ..Default::default()
        };
    }
    // 2. txnId dedup — a replay is answered 200 but never re-dispatched (H.4).
    if dedup.is_duplicate_and_mark(txn_id) {
        return TransactionReport {
            rejected: Some(RejectReason::DuplicateTxn),
            ..Default::default()
        };
    }
    // 3. filter + resolve + dispatch.
    let mut report = TransactionReport::default();
    for event in &body.events {
        if !event.is_room_message() {
            report.skipped += 1;
            continue;
        }
        if is_own_sender(&event.sender, cfg) {
            report.skipped += 1;
            continue;
        }
        match store.get_portal_by_room(&event.room_id) {
            Ok(Some(portal)) => {
                handler.handle(&portal, event);
                report.admitted += 1;
            }
            // Unbridged room (G.2 step 3) or a store error → drop, never forward.
            _ => report.skipped += 1,
        }
    }
    report
}

struct ReceiverInner {
    store: Box<dyn MappingStore + Send>,
    dedup: TxnDeduper,
}

/// The shared, thread-safe receiver state wired into the axum router.
pub struct Receiver {
    cfg: ReceiverConfig,
    inner: Mutex<ReceiverInner>,
    handler: Arc<dyn OutboundHandler>,
}

impl Receiver {
    /// Build a receiver. `dedup_cap` bounds the in-process `txnId` LRU (H.4).
    pub fn new(
        cfg: ReceiverConfig,
        store: Box<dyn MappingStore + Send>,
        dedup_cap: usize,
        handler: Arc<dyn OutboundHandler>,
    ) -> Self {
        Self {
            cfg,
            inner: Mutex::new(ReceiverInner {
                store,
                dedup: TxnDeduper::new(dedup_cap),
            }),
            handler,
        }
    }

    /// Run one transaction through the pure pipeline under the state lock.
    pub fn process(
        &self,
        txn_id: &str,
        access_token: &str,
        body: &AppserviceTransaction,
    ) -> TransactionReport {
        let mut inner = self.inner.lock().unwrap();
        // Split the guard's borrows: `store` (shared) and `dedup` (exclusive) are
        // disjoint fields, so the pipeline can take both in one call.
        let ReceiverInner { store, dedup } = &mut *inner;
        process_transaction(
            &self.cfg,
            txn_id,
            access_token,
            body,
            store.as_ref(),
            dedup,
            self.handler.as_ref(),
        )
    }
}

/// The `?access_token=<hs_token>` query Synapse appends (E.1).
#[derive(Debug, Deserialize)]
struct AccessTokenQuery {
    access_token: Option<String>,
}

/// Resolve the presented `hs_token` from EITHER the legacy `?access_token=` query
/// param OR the `Authorization: Bearer <hs_token>` header (MSC2684). Synapse 1.157+
/// authenticates appservice requests via the header; older homeservers (and this
/// repo's own synthetic `putTransaction` probes) use the query param. Accepting
/// both keeps the receiver portable across homeserver versions.
fn resolve_hs_token(q: &AccessTokenQuery, headers: &HeaderMap) -> String {
    if let Some(tok) = q.access_token.as_ref().filter(|t| !t.is_empty()) {
        return tok.clone();
    }
    if let Some(value) = headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
    {
        let trimmed = value.trim();
        for prefix in ["Bearer ", "bearer "] {
            if let Some(rest) = trimmed.strip_prefix(prefix) {
                return rest.trim().to_string();
            }
        }
    }
    String::new()
}

async fn put_transaction(
    State(recv): State<Arc<Receiver>>,
    Path(txn_id): Path<String>,
    Query(q): Query<AccessTokenQuery>,
    headers: HeaderMap,
    Json(body): Json<AppserviceTransaction>,
) -> StatusCode {
    let token = resolve_hs_token(&q, &headers);
    let report = recv.process(&txn_id, &token, &body);
    match report.rejected {
        // A bad token is the only hard failure; a duplicate txn is idempotent-200.
        Some(RejectReason::BadToken) => StatusCode::FORBIDDEN,
        _ => StatusCode::OK,
    }
}

/// The appservice HTTP surface: `PUT /_matrix/app/v1/transactions/{txnId}`.
pub fn router(recv: Arc<Receiver>) -> Router {
    Router::new()
        .route("/_matrix/app/v1/transactions/{txnId}", put(put_transaction))
        .with_state(recv)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::persist::sqlite::SqliteMappingStore;

    struct RecordingHandler {
        recorded: Mutex<Vec<(String, String)>>,
    }

    impl RecordingHandler {
        fn new() -> Self {
            Self {
                recorded: Mutex::new(Vec::new()),
            }
        }
        fn recorded(&self) -> Vec<(String, String)> {
            self.recorded.lock().unwrap().clone()
        }
    }

    impl OutboundHandler for RecordingHandler {
        fn handle(&self, portal: &PortalRow, event: &MatrixEvent) {
            self.recorded
                .lock()
                .unwrap()
                .push((portal.matrix_room_id.clone(), event.event_id.clone()));
        }
    }

    fn cfg() -> ReceiverConfig {
        ReceiverConfig {
            hs_token: "hs-secret".to_string(),
            platform: Platform::WechatPersonal,
            homeserver: "localhost".to_string(),
        }
    }

    fn seeded_store() -> SqliteMappingStore {
        let store = SqliteMappingStore::in_memory().unwrap();
        store
            .upsert_portal(&PortalRow {
                platform: Platform::WechatPersonal,
                remote_conversation_id: "12345@chatroom".to_string(),
                matrix_room_id: "!bridged:localhost".to_string(),
                created_at: 1,
            })
            .unwrap();
        store
    }

    fn message(event_id: &str, room_id: &str, sender: &str) -> MatrixEvent {
        MatrixEvent {
            event_id: event_id.to_string(),
            event_type: "m.room.message".to_string(),
            room_id: room_id.to_string(),
            sender: sender.to_string(),
            state_key: None,
            content: serde_json::json!({ "msgtype": "m.text", "body": "hi" }),
            origin_server_ts: Some(1),
        }
    }

    #[test]
    fn localpart_and_own_sender_guard() {
        assert_eq!(localpart("@wx_bob:localhost"), Some("wx_bob"));
        assert_eq!(localpart("not-an-mxid"), None);
        assert_eq!(localpart("@:localhost"), None);

        let c = cfg();
        // AS bot + ghosts are own senders...
        assert!(is_own_sender("@matrix-china-wechat:localhost", &c));
        assert!(is_own_sender("@wx_bob:localhost", &c));
        // ...but the DSH-Movie bot and humans are forwarded.
        assert!(!is_own_sender("@dsh-movie-bot:localhost", &c));
        assert!(!is_own_sender("@alice:localhost", &c));
        // A different platform's ghost is not this bridge's own sender.
        assert!(!is_own_sender("@wc_carol:localhost", &c));
    }

    #[test]
    fn bad_token_is_rejected_without_dispatch() {
        let store = seeded_store();
        let handler = RecordingHandler::new();
        let mut dedup = TxnDeduper::new(16);
        let body = AppserviceTransaction {
            events: vec![message("$1", "!bridged:localhost", "@alice:localhost")],
        };
        let report =
            process_transaction(&cfg(), "t1", "wrong", &body, &store, &mut dedup, &handler);
        assert_eq!(report.rejected, Some(RejectReason::BadToken));
        assert!(handler.recorded().is_empty());
    }

    #[test]
    fn duplicate_txn_is_idempotent_and_not_redispatched() {
        let store = seeded_store();
        let handler = RecordingHandler::new();
        let mut dedup = TxnDeduper::new(16);
        let body = AppserviceTransaction {
            events: vec![message("$1", "!bridged:localhost", "@alice:localhost")],
        };
        let first = process_transaction(
            &cfg(),
            "t1",
            "hs-secret",
            &body,
            &store,
            &mut dedup,
            &handler,
        );
        assert_eq!(first.admitted, 1);
        let second = process_transaction(
            &cfg(),
            "t1",
            "hs-secret",
            &body,
            &store,
            &mut dedup,
            &handler,
        );
        assert_eq!(second.rejected, Some(RejectReason::DuplicateTxn));
        assert_eq!(handler.recorded().len(), 1);
    }

    #[test]
    fn filters_echo_state_and_unbridged_events() {
        let store = seeded_store();
        let handler = RecordingHandler::new();
        let mut dedup = TxnDeduper::new(16);
        let mut state_event = message("$s", "!bridged:localhost", "@alice:localhost");
        state_event.state_key = Some("".to_string());
        let body = AppserviceTransaction {
            events: vec![
                message("$ok", "!bridged:localhost", "@alice:localhost"), // admitted
                message("$echo", "!bridged:localhost", "@wx_bob:localhost"), // own ghost
                message(
                    "$bot",
                    "!bridged:localhost",
                    "@matrix-china-wechat:localhost",
                ), // AS bot
                message("$dsh", "!bridged:localhost", "@dsh-movie-bot:localhost"), // admitted
                message("?unbridged", "?unbridged:localhost", "@alice:localhost"), // unknown room
                state_event,                                              // state, not message
            ],
        };
        let report = process_transaction(
            &cfg(),
            "t1",
            "hs-secret",
            &body,
            &store,
            &mut dedup,
            &handler,
        );
        assert_eq!(report.admitted, 2);
        assert_eq!(report.skipped, 4);
        let recorded = handler.recorded();
        assert_eq!(recorded[0].1, "$ok");
        assert_eq!(recorded[1].1, "$dsh");
    }

    #[tokio::test]
    async fn router_dispatches_and_rejects_bad_token() {
        use axum::body::Body;
        use axum::http::{header, Request};
        use tower::ServiceExt;

        let handler = Arc::new(RecordingHandler::new());
        let recv = Arc::new(Receiver::new(
            cfg(),
            Box::new(seeded_store()),
            16,
            handler.clone(),
        ));
        let app = router(recv);

        let body = serde_json::to_string(&AppserviceTransaction {
            events: vec![message("$1", "!bridged:localhost", "@alice:localhost")],
        })
        .unwrap();

        let ok_req = Request::builder()
            .method("PUT")
            .uri("/_matrix/app/v1/transactions/t1?access_token=hs-secret")
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(body.clone()))
            .unwrap();
        let resp = app.clone().oneshot(ok_req).await.unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(handler.recorded().len(), 1);

        // Same txn id replayed → idempotent 200, no re-dispatch.
        let dup_req = Request::builder()
            .method("PUT")
            .uri("/_matrix/app/v1/transactions/t1?access_token=hs-secret")
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(body.clone()))
            .unwrap();
        let resp = app.clone().oneshot(dup_req).await.unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(handler.recorded().len(), 1);

        // Wrong token → 403, still no dispatch.
        let bad_req = Request::builder()
            .method("PUT")
            .uri("/_matrix/app/v1/transactions/t2?access_token=nope")
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(body))
            .unwrap();
        let resp = app.oneshot(bad_req).await.unwrap();
        assert_eq!(resp.status(), StatusCode::FORBIDDEN);
        assert_eq!(handler.recorded().len(), 1);
    }

    #[tokio::test]
    async fn router_accepts_hs_token_via_authorization_header() {
        // Synapse 1.157+ presents the hs_token via `Authorization: Bearer <hs_token>`
        // (MSC2684) with NO `?access_token=` query param. The receiver must accept it.
        use axum::body::Body;
        use axum::http::{header, Request};
        use tower::ServiceExt;

        let handler = Arc::new(RecordingHandler::new());
        let recv = Arc::new(Receiver::new(
            cfg(),
            Box::new(seeded_store()),
            16,
            handler.clone(),
        ));
        let app = router(recv);

        let body = serde_json::to_string(&AppserviceTransaction {
            events: vec![message("$h1", "!bridged:localhost", "@alice:localhost")],
        })
        .unwrap();

        // Correct token in the header, no query param → 200 + dispatch.
        let ok_req = Request::builder()
            .method("PUT")
            .uri("/_matrix/app/v1/transactions/hdr-ok")
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::AUTHORIZATION, "Bearer hs-secret")
            .body(Body::from(body.clone()))
            .unwrap();
        let resp = app.clone().oneshot(ok_req).await.unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(handler.recorded().len(), 1);

        // Wrong token in the header → 403, no dispatch.
        let bad_req = Request::builder()
            .method("PUT")
            .uri("/_matrix/app/v1/transactions/hdr-bad")
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::AUTHORIZATION, "Bearer wrong")
            .body(Body::from(body))
            .unwrap();
        let resp = app.oneshot(bad_req).await.unwrap();
        assert_eq!(resp.status(), StatusCode::FORBIDDEN);
        assert_eq!(handler.recorded().len(), 1);
    }
}
