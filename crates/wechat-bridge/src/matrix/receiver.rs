//! The axum appservice transaction receiver (design.md E.1 escape hatch).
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
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, put};
use axum::{Json, Router};
use serde::Deserialize;

use crate::core::health::HealthReport;
use crate::core::ids::platform_prefix;
use crate::core::registration::as_bot_mxid;
use crate::core::types::Platform;
use crate::persist::dedup::TxnDeduper;
use crate::persist::store::{MappingStore, PortalRow};

use super::events::{AppserviceTransaction, MatrixEvent};

/// An I.1 `/health` provider (M6): computes the report served by `GET /health`.
/// The report's `http_status` drives the response code (200 ok / 503 degraded).
pub type HealthProvider = Arc<dyn Fn() -> HealthReport + Send + Sync>;
/// An I.6 Tier-2 `/metrics` provider (M6): renders the Prometheus text
/// exposition served by `GET /metrics` (present only when Prometheus is enabled).
pub type MetricsProvider = Arc<dyn Fn() -> String + Send + Sync>;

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

/// The control-room sink (design.md G.3 / I.11, M6). When an admitted event's room
/// is a configured control room, [`process_transaction`] hands it here INSTEAD of
/// forwarding it to a platform. Declared structurally (not tied to a concrete
/// dispatcher) so the pure receiver never depends on the runtime — mirroring the
/// TS `ControlRoomSink` interface and avoiding an import cycle.
pub trait ControlRoomSink: Send + Sync {
    /// True when `room_id` is one of the configured control rooms.
    fn is_control_room(&self, room_id: &str) -> bool;
    /// Accept a control-room event for (async) command dispatch.
    fn submit(&self, event: &MatrixEvent);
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
// The 8th param (`control_room`) mirrors the TS `processTransaction` M6 signature.
#[allow(clippy::too_many_arguments)]
pub fn process_transaction<H>(
    cfg: &ReceiverConfig,
    txn_id: &str,
    access_token: &str,
    body: &AppserviceTransaction,
    store: &dyn MappingStore,
    dedup: &mut TxnDeduper,
    handler: &H,
    control_room: Option<&dyn ControlRoomSink>,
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
        // G.3/I.11: a control-room event is dispatched to the operator command
        // handler, NOT forwarded to a platform (checked before the portal lookup).
        if let Some(sink) = control_room {
            if sink.is_control_room(&event.room_id) {
                sink.submit(event);
                report.admitted += 1;
                continue;
            }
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
    control_room: Option<Arc<dyn ControlRoomSink>>,
    health: Option<HealthProvider>,
    metrics: Option<MetricsProvider>,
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
            control_room: None,
            health: None,
            metrics: None,
        }
    }

    /// Attach the G.3/I.11 control-room sink (M6). When set, admitted events in a
    /// configured control room are dispatched here instead of to a platform.
    pub fn with_control_room(mut self, sink: Arc<dyn ControlRoomSink>) -> Self {
        self.control_room = Some(sink);
        self
    }

    /// Attach the I.1 `/health` provider (M6). When set, `GET /health` is served on
    /// the SAME loopback listener; the report's `http_status` drives the code.
    pub fn with_health<F>(mut self, provider: F) -> Self
    where
        F: Fn() -> HealthReport + Send + Sync + 'static,
    {
        self.health = Some(Arc::new(provider));
        self
    }

    /// Attach the I.6 Tier-2 `/metrics` provider (M6). When set (Prometheus
    /// enabled), `GET /metrics` returns the text exposition; otherwise it 404s.
    pub fn with_metrics<F>(mut self, provider: F) -> Self
    where
        F: Fn() -> String + Send + Sync + 'static,
    {
        self.metrics = Some(Arc::new(provider));
        self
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
            self.control_room.as_deref(),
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

/// The standard `M_NOT_FOUND` 404 (unknown endpoint / disabled route).
fn not_found() -> Response {
    (
        StatusCode::NOT_FOUND,
        Json(serde_json::json!({
            "errcode": "M_NOT_FOUND",
            "error": "unknown endpoint"
        })),
    )
        .into_response()
}

/// I.1 `GET /health`: the report's `http_status` (200 ok / 503 degraded/stalled)
/// drives the response code; 404 when no provider is wired.
async fn get_health(State(recv): State<Arc<Receiver>>) -> Response {
    let Some(provider) = recv.health.as_ref() else {
        return not_found();
    };
    let report = provider();
    let status = StatusCode::from_u16(report.http_status).unwrap_or(StatusCode::OK);
    (status, Json(report)).into_response()
}

/// I.6 Tier-2 `GET /metrics`: the Prometheus text exposition; 404 when the
/// provider is absent (Prometheus disabled).
async fn get_metrics(State(recv): State<Arc<Receiver>>) -> Response {
    let Some(provider) = recv.metrics.as_ref() else {
        return not_found();
    };
    (
        [(
            header::CONTENT_TYPE,
            "text/plain; version=0.0.4; charset=utf-8",
        )],
        provider(),
    )
        .into_response()
}

/// The appservice HTTP surface: `PUT /_matrix/app/v1/transactions/{txnId}` plus the
/// M6 operator routes `GET /health` (I.1) and `GET /metrics` (I.6 Tier-2), all on
/// the SAME loopback listener. `/health` + `/metrics` 404 when unwired/disabled.
pub fn router(recv: Arc<Receiver>) -> Router {
    Router::new()
        .route("/_matrix/app/v1/transactions/{txnId}", put(put_transaction))
        .route("/health", get(get_health))
        .route("/metrics", get(get_metrics))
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
        let report = process_transaction(
            &cfg(),
            "t1",
            "wrong",
            &body,
            &store,
            &mut dedup,
            &handler,
            None,
        );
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
            None,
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
            None,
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
            None,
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

    /// A [`ControlRoomSink`] that records submitted event ids for a fixed room set.
    struct RecordingSink {
        control_rooms: Vec<String>,
        submitted: Mutex<Vec<String>>,
    }

    impl RecordingSink {
        fn new(rooms: &[&str]) -> Self {
            Self {
                control_rooms: rooms.iter().map(|r| (*r).to_string()).collect(),
                submitted: Mutex::new(Vec::new()),
            }
        }
        fn submitted(&self) -> Vec<String> {
            self.submitted.lock().unwrap().clone()
        }
    }

    impl ControlRoomSink for RecordingSink {
        fn is_control_room(&self, room_id: &str) -> bool {
            self.control_rooms.iter().any(|r| r == room_id)
        }
        fn submit(&self, event: &MatrixEvent) {
            self.submitted.lock().unwrap().push(event.event_id.clone());
        }
    }

    #[test]
    fn control_room_events_are_dispatched_not_forwarded() {
        let store = seeded_store();
        let handler = RecordingHandler::new();
        let sink = RecordingSink::new(&["!control:localhost"]);
        let mut dedup = TxnDeduper::new(16);
        let body = AppserviceTransaction {
            events: vec![
                message("$cmd", "!control:localhost", "@alice:localhost"), // control room
                message("$chat", "!bridged:localhost", "@alice:localhost"), // portal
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
            Some(&sink),
        );
        // Both admitted; the control-room event goes to the sink, the portal one to
        // the platform handler (G.3/I.11: never forwarded to a platform).
        assert_eq!(report.admitted, 2);
        assert_eq!(report.skipped, 0);
        assert_eq!(sink.submitted(), vec!["$cmd".to_string()]);
        let recorded = handler.recorded();
        assert_eq!(recorded.len(), 1);
        assert_eq!(recorded[0].1, "$chat");
    }

    #[tokio::test]
    async fn router_serves_health_and_metrics() {
        use crate::core::health::{compute_health, HealthInput};
        use axum::body::{to_bytes, Body};
        use axum::http::Request;
        use tower::ServiceExt;

        let handler = Arc::new(RecordingHandler::new());
        let recv = Arc::new(
            Receiver::new(cfg(), Box::new(seeded_store()), 16, handler)
                .with_health(|| {
                    compute_health(&HealthInput {
                        synapse: true,
                        ffmpeg: Some(true),
                        now_ms: 0,
                        stall_threshold_ms: 60_000,
                        adapters: vec![],
                    })
                })
                .with_metrics(|| "# HELP demo help\n".to_string()),
        );
        let app = router(recv);

        // GET /health -> 200 + JSON report (status ok, httpStatus 200).
        let health_req = Request::builder()
            .method("GET")
            .uri("/health")
            .body(Body::empty())
            .unwrap();
        let resp = app.clone().oneshot(health_req).await.unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        let bytes = to_bytes(resp.into_body(), usize::MAX).await.unwrap();
        let report: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(report["status"], "ok");
        assert_eq!(report["httpStatus"], 200);

        // GET /metrics -> 200 + Prometheus text exposition.
        let metrics_req = Request::builder()
            .method("GET")
            .uri("/metrics")
            .body(Body::empty())
            .unwrap();
        let resp = app.clone().oneshot(metrics_req).await.unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(
            resp.headers().get(header::CONTENT_TYPE).unwrap(),
            "text/plain; version=0.0.4; charset=utf-8"
        );
        let bytes = to_bytes(resp.into_body(), usize::MAX).await.unwrap();
        assert_eq!(&bytes[..], b"# HELP demo help\n");
    }

    #[tokio::test]
    async fn router_404s_health_and_metrics_when_unwired() {
        use axum::body::Body;
        use axum::http::Request;
        use tower::ServiceExt;

        let handler = Arc::new(RecordingHandler::new());
        let recv = Arc::new(Receiver::new(cfg(), Box::new(seeded_store()), 16, handler));
        let app = router(recv);

        for uri in ["/health", "/metrics"] {
            let req = Request::builder()
                .method("GET")
                .uri(uri)
                .body(Body::empty())
                .unwrap();
            let resp = app.clone().oneshot(req).await.unwrap();
            assert_eq!(resp.status(), StatusCode::NOT_FOUND);
        }
    }
}
