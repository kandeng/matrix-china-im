//! M8 Batch C — duplicate/echo suppression under load (Rust mirror of
//! `packages/core/test/load-dedup.test.ts`). The SAME burst vectors drive the
//! native dedup + echo filter, asserting byte-for-byte parity with the TS
//! counters: 1005 relayed / 1000 dropped / 1 portal, `dedup_dropped_total` == 1000,
//! `messages_total{direction=in}` == 1005, a fully loop-guarded echo storm, an
//! idempotent txnId replay (DEDUP-3), a bounded DEDUP-5 prune, and a txnId LRU
//! that never grows past its capacity.

use std::collections::BTreeMap;
use std::sync::Mutex;

use matrix_china_wechat::core::metrics::{create_bridge_registry, LabelValues, MetricsRegistry};
use matrix_china_wechat::core::types::Platform;
use matrix_china_wechat::matrix::{
    process_transaction, AppserviceTransaction, MatrixEvent, OutboundHandler, ReceiverConfig,
    RejectReason,
};
use matrix_china_wechat::persist::dedup::{DedupConfig, Deduper};
use matrix_china_wechat::persist::{MappingStore, PortalRow, SqliteMappingStore, TxnDeduper};

const PLATFORM: Platform = Platform::Wecom;
const ROOM: &str = "!portal:localhost";
const HS_TOKEN: &str = "hs-secret";
const AS_BOT: &str = "@matrix-china-wecom:localhost";
const OPERATOR: &str = "@operator:localhost";
const GHOST_ALICE: &str = "@wc_alice:localhost";
const DAY_MS: i64 = 24 * 60 * 60 * 1000;

fn platform_labels() -> LabelValues {
    let mut m = BTreeMap::new();
    m.insert("platform".to_string(), "wecom".to_string());
    m
}

fn inbound_labels() -> LabelValues {
    let mut m = platform_labels();
    m.insert("direction".to_string(), "in".to_string());
    m
}

/// Records the event ids forwarded to a platform (the outbound sink).
struct RecordingHandler {
    recorded: Mutex<Vec<String>>,
}
impl RecordingHandler {
    fn new() -> Self {
        Self {
            recorded: Mutex::new(Vec::new()),
        }
    }
    fn len(&self) -> usize {
        self.recorded.lock().unwrap().len()
    }
}
impl OutboundHandler for RecordingHandler {
    fn handle(&self, _portal: &PortalRow, event: &MatrixEvent) {
        self.recorded.lock().unwrap().push(event.event_id.clone());
    }
}

fn cfg() -> ReceiverConfig {
    ReceiverConfig {
        hs_token: HS_TOKEN.to_string(),
        platform: PLATFORM,
        homeserver: "localhost".to_string(),
    }
}

fn message(event_id: &str, sender: &str) -> MatrixEvent {
    MatrixEvent {
        event_id: event_id.to_string(),
        event_type: "m.room.message".to_string(),
        room_id: ROOM.to_string(),
        sender: sender.to_string(),
        state_key: None,
        content: serde_json::json!({ "msgtype": "m.text", "body": "hi" }),
        origin_server_ts: Some(0),
    }
}

fn portal() -> PortalRow {
    PortalRow {
        platform: PLATFORM,
        remote_conversation_id: "conv1".to_string(),
        matrix_room_id: ROOM.to_string(),
        created_at: 0,
    }
}

/// One inbound event through DEDUP-1: a replay within TTL is dropped (and counted),
/// otherwise it is relayed, its portal upserted (idempotent) and its id marked.
/// Returns `true` when the event was relayed. Mirrors the TS `simulateReconnect`
/// inner loop + the `InboundPipeline.handle` dedup/metrics path.
#[allow(clippy::too_many_arguments)]
fn process_inbound(
    store: &SqliteMappingStore,
    dedup: &Deduper<'_>,
    reg: &mut MetricsRegistry,
    id: &str,
    now_ms: i64,
) -> bool {
    if dedup.is_inbound_duplicate(PLATFORM, id, now_ms).unwrap() {
        reg.inc("matrix_china_dedup_dropped_total", platform_labels(), 1.0);
        return false;
    }
    reg.inc("matrix_china_messages_total", inbound_labels(), 1.0);
    store
        .upsert_portal(&PortalRow {
            platform: PLATFORM,
            remote_conversation_id: "conv1".to_string(),
            matrix_room_id: "!conv1:localhost".to_string(),
            created_at: now_ms,
        })
        .unwrap();
    dedup.mark_inbound(PLATFORM, id, now_ms).unwrap();
    true
}

#[test]
fn inbound_burst_across_reconnect_relays_exactly_once() {
    let store = SqliteMappingStore::in_memory().unwrap();
    let dedup = Deduper::with_config(&store, DedupConfig { ttl_ms: DAY_MS });
    let mut reg = create_bridge_registry();

    let unique = 1000usize;
    let new = 5usize;
    let mut relayed = 0usize;
    let mut dropped = 0usize;

    // Pre-disconnect: 1000 unique messages, each relayed once.
    for i in 0..unique {
        if process_inbound(&store, &dedup, &mut reg, &format!("m{i}"), 0) {
            relayed += 1;
        } else {
            dropped += 1;
        }
    }
    // Reconnect: replay the whole 1000-message gap, interleaved with 5 new ids.
    for i in 0..unique {
        if process_inbound(&store, &dedup, &mut reg, &format!("m{i}"), 0) {
            relayed += 1;
        } else {
            dropped += 1;
        }
        if i < new && process_inbound(&store, &dedup, &mut reg, &format!("n{i}"), 0) {
            relayed += 1;
        }
    }

    // Exactly-once relay, no portal duplication, and the I.6 counters match the TS.
    assert_eq!(relayed, unique + new, "relayed parity");
    assert_eq!(dropped, unique, "dropped parity");
    assert_eq!(store.portal_count().unwrap(), 1, "no portal duplication");
    assert_eq!(
        reg.get("matrix_china_dedup_dropped_total", &platform_labels()) as usize,
        unique,
        "dedup_dropped_total parity"
    );
    assert_eq!(
        reg.get("matrix_china_messages_total", &inbound_labels()) as usize,
        unique + new,
        "messages_in parity"
    );
}

#[test]
fn dedup5_prune_is_bounded_and_readmits_after_ttl() {
    let store = SqliteMappingStore::in_memory().unwrap();
    let dedup = Deduper::with_config(&store, DedupConfig { ttl_ms: DAY_MS });
    dedup.mark_inbound(PLATFORM, "m1", 0).unwrap();
    // Within TTL the replay is dropped.
    assert!(dedup.is_inbound_duplicate(PLATFORM, "m1", 0).unwrap());
    // Prune at TTL+1 reaps the expired mark (bounded memory) → id re-admissible.
    let pruned = dedup.prune(DAY_MS + 1).unwrap();
    assert_eq!(pruned, 1);
    assert!(!dedup
        .is_inbound_duplicate(PLATFORM, "m1", DAY_MS + 1)
        .unwrap());
}

#[test]
fn replayed_txn_is_idempotent_and_never_reforwards() {
    let store = SqliteMappingStore::in_memory().unwrap();
    store.upsert_portal(&portal()).unwrap();
    let handler = RecordingHandler::new();
    let mut dedup = TxnDeduper::new(4096);
    let body = AppserviceTransaction {
        events: vec![message("$e1", OPERATOR), message("$e2", OPERATOR)],
    };

    let first = process_transaction(
        &cfg(),
        "txn-burst",
        HS_TOKEN,
        &body,
        &store,
        &mut dedup,
        &handler,
        None,
    );
    assert_eq!(first.admitted, 2);
    assert_eq!(first.skipped, 0);

    // Synapse replays the SAME txnId (at-least-once) → rejected, never re-forwarded.
    let replay = process_transaction(
        &cfg(),
        "txn-burst",
        HS_TOKEN,
        &body,
        &store,
        &mut dedup,
        &handler,
        None,
    );
    assert_eq!(replay.rejected, Some(RejectReason::DuplicateTxn));
    assert_eq!(replay.admitted, 0);
    assert_eq!(handler.len(), 2, "only the first batch was forwarded");
}

#[test]
fn echo_storm_of_own_senders_is_fully_loop_guarded() {
    let store = SqliteMappingStore::in_memory().unwrap();
    store.upsert_portal(&portal()).unwrap();
    let handler = RecordingHandler::new();
    let mut dedup = TxnDeduper::new(4096);

    // A burst of our own ghosts / AS-bot / m.notice feedback echoing back.
    let mut events = Vec::with_capacity(1500);
    for i in 0..500 {
        events.push(message(&format!("$g{i}"), GHOST_ALICE));
        events.push(message(&format!("$b{i}"), AS_BOT));
        let mut notice = message(&format!("$n{i}"), AS_BOT);
        notice.content = serde_json::json!({ "msgtype": "m.notice", "body": "notice" });
        events.push(notice);
    }
    let body = AppserviceTransaction { events };
    let report = process_transaction(
        &cfg(),
        "txn-echo",
        HS_TOKEN,
        &body,
        &store,
        &mut dedup,
        &handler,
        None,
    );
    assert_eq!(report.admitted, 0);
    assert_eq!(report.skipped, 1500);
    assert_eq!(handler.len(), 0, "no own-sender event was forwarded");
}

#[test]
fn txn_deduper_lru_is_bounded_at_capacity_under_burst() {
    let cap = 128usize;
    let mut dedup = TxnDeduper::new(cap);
    // Feed far more txnIds than the cap; retention must not grow without bound.
    for i in 0..2000 {
        assert!(!dedup.is_duplicate_and_mark(&format!("txn-{i}")));
    }
    assert!(dedup.len() <= cap);
    // The oldest entries evicted (a replay of one is re-accepted)…
    assert!(!dedup.is_duplicate_and_mark("txn-0"));
    // …while a recent one is still remembered as a duplicate.
    assert!(dedup.is_duplicate_and_mark("txn-1999"));
    assert!(dedup.len() <= cap);
}
