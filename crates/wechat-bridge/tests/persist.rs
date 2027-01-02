//! Batch B parity tests (design.md Part H). These mirror the TypeScript persistence
//! suites so the Rust store is behaviourally identical to `packages/core`:
//!
//! - `packages/core/test/sqlite-store.test.ts` (portal/ghost/event/dedup/outbox/session)
//! - `packages/core/test/outbox.test.ts` (backoff/circuit-breaker/FIFO drain)
//!
//! plus the WeChat-only custody journal (D7 replay-safety) and DEDUP-3/4 guards.

use std::cell::Cell;

use matrix_china_wechat::core::types::{Platform, SendResult};
use matrix_china_wechat::persist::outbox::BreakerConfig;
use matrix_china_wechat::persist::{
    backoff_delay, send_idempotency_key, CircuitBreaker, CustodyEntry, CustodyJournal,
    CustodyState, Deduper, Direction, EventMappingRow, GhostRow, MappingStore, Outbox,
    OutboxEnqueue, PortalRow, SessionRow, SqliteMappingStore, TxnDeduper, DEFAULT_OUTBOX_CONFIG,
};

fn store() -> SqliteMappingStore {
    SqliteMappingStore::in_memory().expect("open in-memory store")
}

fn portal(room: &str) -> PortalRow {
    PortalRow {
        platform: Platform::WechatPersonal,
        remote_conversation_id: "c1@chatroom".to_string(),
        matrix_room_id: room.to_string(),
        created_at: 1000,
    }
}

// --- sqlite-store.test.ts parity -------------------------------------------------

#[test]
fn portal_upsert_is_idempotent_first_writer_wins() {
    let s = store();
    let a = s.upsert_portal(&portal("!first:dom")).unwrap();
    let b = s.upsert_portal(&portal("!second:dom")).unwrap();
    assert_eq!(a.matrix_room_id, "!first:dom");
    assert_eq!(b.matrix_room_id, "!first:dom");
    assert_eq!(s.portal_count().unwrap(), 1);
    assert_eq!(
        s.get_portal_by_room("!first:dom")
            .unwrap()
            .unwrap()
            .remote_conversation_id,
        "c1@chatroom"
    );
    assert_eq!(
        s.get_portal_by_remote(Platform::WechatPersonal, "c1@chatroom")
            .unwrap()
            .unwrap()
            .matrix_room_id,
        "!first:dom"
    );
}

#[test]
fn ghost_upsert_keeps_first_mxid_but_refreshes_profile() {
    let s = store();
    let g1 = GhostRow {
        platform: Platform::Wecom,
        remote_user_id: "u1".to_string(),
        matrix_user_id: "@wc_u1:dom".to_string(),
        display_name: "Old".to_string(),
        avatar_url: None,
        updated_at: 1,
        last_seen_at: 1,
    };
    s.upsert_ghost(&g1).unwrap();
    let g2 = GhostRow {
        matrix_user_id: "@SHOULD_NOT_WIN:dom".to_string(),
        display_name: "New".to_string(),
        avatar_url: Some("mxc://x/y".to_string()),
        updated_at: 2,
        last_seen_at: 2,
        ..g1.clone()
    };
    let got = s.upsert_ghost(&g2).unwrap();
    assert_eq!(got.matrix_user_id, "@wc_u1:dom");
    assert_eq!(got.display_name, "New");
    assert_eq!(got.avatar_url.as_deref(), Some("mxc://x/y"));
    assert_eq!(got.last_seen_at, 2);
}

#[test]
fn event_mapping_round_trips_both_directions() {
    let s = store();
    s.put_event_mapping(&EventMappingRow {
        platform: Platform::Dingtalk,
        remote_message_id: "m1".to_string(),
        matrix_event_id: "$e1".to_string(),
        direction: Direction::In,
        created_at: 5,
    })
    .unwrap();
    assert_eq!(
        s.get_matrix_event_id(Platform::Dingtalk, "m1")
            .unwrap()
            .as_deref(),
        Some("$e1")
    );
    let back = s.get_remote_message_id("$e1").unwrap().unwrap();
    assert_eq!(back.platform, Platform::Dingtalk);
    assert_eq!(back.remote_message_id, "m1");
    assert!(s.get_remote_message_id("$nope").unwrap().is_none());
}

#[test]
fn dedup_honours_ttl_and_prune_count() {
    let s = store();
    s.dedup_mark(Platform::WechatPersonal, "m1", Direction::In, 1000)
        .unwrap();
    assert!(s
        .dedup_check(Platform::WechatPersonal, "m1", Direction::In, 1500, 1000)
        .unwrap());
    assert!(!s
        .dedup_check(Platform::WechatPersonal, "m1", Direction::In, 3000, 1000)
        .unwrap());
    s.dedup_mark(Platform::WechatPersonal, "m2", Direction::In, 1000)
        .unwrap();
    assert_eq!(s.dedup_prune(3000, 1000).unwrap(), 2);
    assert_eq!(s.dedup_prune(3000, 1000).unwrap(), 0);
}

#[test]
fn outbox_drains_per_conversation_fifo_and_respects_next_attempt_at() {
    let s = store();
    s.outbox_enqueue(&OutboxEnqueue {
        platform: Platform::Wecom,
        remote_conversation_id: "b".to_string(),
        payload_json: r#"{"n":1}"#.to_string(),
        created_at: 10,
        next_attempt_at: 0,
    })
    .unwrap();
    s.outbox_enqueue(&OutboxEnqueue {
        platform: Platform::Wecom,
        remote_conversation_id: "a".to_string(),
        payload_json: r#"{"n":2}"#.to_string(),
        created_at: 20,
        next_attempt_at: 0,
    })
    .unwrap();
    let id3 = s
        .outbox_enqueue(&OutboxEnqueue {
            platform: Platform::Wecom,
            remote_conversation_id: "a".to_string(),
            payload_json: r#"{"n":3}"#.to_string(),
            created_at: 5,
            next_attempt_at: 100,
        })
        .unwrap();
    let due = s.outbox_due(50, 10).unwrap();
    let convs: Vec<&str> = due
        .iter()
        .map(|r| r.remote_conversation_id.as_str())
        .collect();
    assert_eq!(convs, vec!["a", "b"]);
    assert_eq!(due[0].payload_json, r#"{"n":2}"#);
    assert!(!due.iter().any(|r| r.id == id3));
    s.outbox_update(due[0].id, 3, 999).unwrap();
    assert!(!s
        .outbox_due(50, 10)
        .unwrap()
        .iter()
        .any(|r| r.id == due[0].id));
    s.outbox_remove(due[1].id).unwrap();
    assert_eq!(s.outbox_due(50, 10).unwrap().len(), 0);
}

#[test]
fn outbox_requeue_failed_resets_only_failed_rows() {
    let s = store();
    // A fresh row (attempts=0) and a failed row (attempts>0, pushed into the future).
    s.outbox_enqueue(&OutboxEnqueue {
        platform: Platform::Wecom,
        remote_conversation_id: "fresh".to_string(),
        payload_json: r#"{"n":1}"#.to_string(),
        created_at: 1,
        next_attempt_at: 0,
    })
    .unwrap();
    let failed_id = s
        .outbox_enqueue(&OutboxEnqueue {
            platform: Platform::Wecom,
            remote_conversation_id: "failed".to_string(),
            payload_json: r#"{"n":2}"#.to_string(),
            created_at: 2,
            next_attempt_at: 0,
        })
        .unwrap();
    s.outbox_update(failed_id, 4, 10_000).unwrap();
    // Only the failed row is re-queued (attempts reset, re-due at now).
    assert_eq!(s.outbox_requeue_failed(500).unwrap(), 1);
    let due = s.outbox_due(500, 10).unwrap();
    assert!(due.iter().any(|r| r.id == failed_id && r.attempts == 0));
    // Idempotent: nothing has attempts>0 now.
    assert_eq!(s.outbox_requeue_failed(500).unwrap(), 0);
}

#[test]
fn session_round_trips_with_last_writer_wins() {
    let s = store();
    s.put_session(&SessionRow {
        platform: Platform::Dingtalk,
        account_id: "acct".to_string(),
        state_json: r#"{"cursor":1}"#.to_string(),
        updated_at: 1,
    })
    .unwrap();
    s.put_session(&SessionRow {
        platform: Platform::Dingtalk,
        account_id: "acct".to_string(),
        state_json: r#"{"cursor":2}"#.to_string(),
        updated_at: 2,
    })
    .unwrap();
    assert_eq!(
        s.get_session(Platform::Dingtalk, "acct")
            .unwrap()
            .unwrap()
            .state_json,
        r#"{"cursor":2}"#
    );
    assert!(s.get_session(Platform::Dingtalk, "nope").unwrap().is_none());
}

#[test]
fn restart_durability_persists_across_reopen() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("bridge.sqlite3");
    let path_str = path.to_str().unwrap().to_string();
    {
        let s = SqliteMappingStore::open(&path_str).unwrap();
        s.upsert_portal(&portal("!durable:dom")).unwrap();
        s.dedup_mark(Platform::WechatPersonal, "m9", Direction::In, 42)
            .unwrap();
    } // store dropped → connection closed
    {
        let s = SqliteMappingStore::open(&path_str).unwrap();
        assert_eq!(s.portal_count().unwrap(), 1);
        assert_eq!(
            s.get_portal_by_room("!durable:dom")
                .unwrap()
                .unwrap()
                .remote_conversation_id,
            "c1@chatroom"
        );
        assert!(s
            .dedup_check(Platform::WechatPersonal, "m9", Direction::In, 42, 1000)
            .unwrap());
    }
}

// --- outbox.test.ts parity -------------------------------------------------------

#[test]
fn backoff_is_exponential_capped_jittered() {
    let cfg = DEFAULT_OUTBOX_CONFIG;
    let mut half = || 0.5f64;
    let d1 = backoff_delay(1, &cfg, &mut half);
    let d2 = backoff_delay(2, &cfg, &mut half);
    let d3 = backoff_delay(3, &cfg, &mut half);
    assert!(d2 > d1);
    assert!(d3 >= d2);
    let mut one = || 1.0f64;
    assert!(backoff_delay(50, &cfg, &mut one) <= cfg.max_delay_ms);
    // Exact parity with TS: floor(500 * 2^0 * (0.5 + 0.5*0.5)) = floor(375) = 375.
    assert_eq!(d1, 375);
}

#[test]
fn circuit_breaker_opens_after_threshold_half_opens_after_cooldown() {
    let mut b = CircuitBreaker::new(BreakerConfig {
        threshold: 2,
        cooldown_ms: 1000,
    });
    assert!(b.allow(0));
    b.on_failure(0);
    b.on_failure(0);
    assert!(!b.allow(0));
    assert!(b.allow(1001));
    b.on_success();
    assert!(b.allow(1001));
}

#[test]
fn fifo_drain_retries_retriable_then_succeeds() {
    let s = store();
    let mut ob = Outbox::new(&s);
    ob.enqueue(Platform::Dingtalk, "cid", r#"{"t":1}"#, 0)
        .unwrap();
    let calls = Cell::new(0usize);
    // Pass 1: retriable failure → row stays, attempts bumped, next_attempt_at pushed.
    let mut rng = || 0.5f64;
    ob.drain(0, &mut rng, &|_payload| {
        calls.set(calls.get() + 1);
        SendResult::err(true, "net")
    })
    .unwrap();
    assert_eq!(calls.get(), 1);
    let after = s.outbox_due(100_000, 10).unwrap();
    assert_eq!(after.len(), 1);
    assert_eq!(after[0].attempts, 1);
    // Pass 2: success → row removed.
    ob.drain(100_000, &mut rng, &|_payload| {
        calls.set(calls.get() + 1);
        SendResult::ok(Some("S".to_string()))
    })
    .unwrap();
    assert_eq!(calls.get(), 2);
    assert_eq!(s.outbox_due(100_000, 10).unwrap().len(), 0);
}

#[test]
fn fifo_drain_drops_terminal_failure() {
    let s = store();
    let mut ob = Outbox::new(&s);
    ob.enqueue(Platform::Dingtalk, "cid", r#"{"t":1}"#, 0)
        .unwrap();
    let mut rng = || 0.5f64;
    ob.drain(0, &mut rng, &|_p| SendResult::err(false, "platform-reject"))
        .unwrap();
    assert_eq!(s.outbox_due(100_000, 10).unwrap().len(), 0);
}

#[test]
fn fifo_drain_skips_rows_while_breaker_open() {
    let s = store();
    let cfg = matrix_china_wechat::persist::OutboxConfig {
        breaker_threshold: 1,
        breaker_cooldown_ms: 10_000,
        ..DEFAULT_OUTBOX_CONFIG
    };
    let mut ob = Outbox::with_config(&s, cfg);
    ob.enqueue(Platform::Dingtalk, "cid", r#"{"t":1}"#, 0)
        .unwrap();
    let calls = Cell::new(0usize);
    let mut rng = || 0.5f64;
    // First failure opens the breaker (threshold 1).
    ob.drain(0, &mut rng, &|_p| {
        calls.set(calls.get() + 1);
        SendResult::err(true, "net")
    })
    .unwrap();
    assert_eq!(calls.get(), 1);
    // Row is due again by now=1000 (backoff 375ms) but the breaker (cooldown 10s,
    // opened at 0) is still open, so it must be skipped.
    ob.drain(1000, &mut rng, &|_p| {
        calls.set(calls.get() + 1);
        SendResult::err(true, "net")
    })
    .unwrap();
    assert_eq!(calls.get(), 1, "breaker open → sender not invoked again");
}

#[test]
fn fifo_drain_drops_malformed_payload() {
    let s = store();
    let mut ob = Outbox::new(&s);
    ob.enqueue(Platform::Dingtalk, "cid", "not-json{", 0)
        .unwrap();
    let mut rng = || 0.5f64;
    let calls = Cell::new(0usize);
    ob.drain(0, &mut rng, &|_p| {
        calls.set(calls.get() + 1);
        SendResult::ok(None)
    })
    .unwrap();
    assert_eq!(
        calls.get(),
        0,
        "malformed payload dropped without invoking sender"
    );
    assert_eq!(s.outbox_due(100_000, 10).unwrap().len(), 0);
}

// --- dedup (DEDUP-1/2/3/4) -------------------------------------------------------

#[test]
fn send_idempotency_key_matches_sha256_vector() {
    // sha256("abc") — DEDUP-4 concatenates scope + peerId + logicalId with no separator.
    assert_eq!(
        send_idempotency_key("a", "b", "c"),
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    );
}

#[test]
fn deduper_two_layers_via_store() {
    let s = store();
    let d = Deduper::with_config(
        &s,
        matrix_china_wechat::persist::dedup::DedupConfig { ttl_ms: 1000 },
    );
    // DEDUP-1 inbound.
    assert!(!d
        .is_inbound_duplicate(Platform::WechatPersonal, "m1", 0)
        .unwrap());
    d.mark_inbound(Platform::WechatPersonal, "m1", 0).unwrap();
    assert!(d
        .is_inbound_duplicate(Platform::WechatPersonal, "m1", 500)
        .unwrap());
    assert!(!d
        .is_inbound_duplicate(Platform::WechatPersonal, "m1", 5000)
        .unwrap());
    // DEDUP-2 outbound echo is a distinct layer (direction "out").
    assert!(!d.is_own_echo(Platform::WechatPersonal, "m1", 0).unwrap());
    d.mark_outbound_echo(Platform::WechatPersonal, "m1", 0)
        .unwrap();
    assert!(d.is_own_echo(Platform::WechatPersonal, "m1", 0).unwrap());
    // DEDUP-5 prune.
    assert_eq!(d.prune(5000).unwrap(), 2);
}

#[test]
fn txn_deduper_detects_replay_and_evicts_at_capacity() {
    let mut t = TxnDeduper::new(2);
    assert!(!t.is_duplicate_and_mark("txn1"));
    assert!(
        t.is_duplicate_and_mark("txn1"),
        "DEDUP-3 replay → duplicate"
    );
    assert!(!t.is_duplicate_and_mark("txn2"));
    // Inserting a 3rd evicts the oldest (txn1); txn1 is then accepted again.
    assert!(!t.is_duplicate_and_mark("txn3"));
    assert_eq!(t.len(), 2);
    assert!(
        !t.is_duplicate_and_mark("txn1"),
        "evicted → no longer a duplicate"
    );
    assert!(t.is_duplicate_and_mark("txn3"));
}

#[test]
fn txn_deduper_zero_capacity_never_dedups() {
    let mut t = TxnDeduper::new(0);
    assert!(!t.is_duplicate_and_mark("a"));
    assert!(!t.is_duplicate_and_mark("a"));
    assert!(t.is_empty());
}

// --- custody journal (D7 replay-safety) -----------------------------------------

fn entry(seq: u64, state: CustodyState, key: &str) -> CustodyEntry {
    CustodyEntry {
        seq,
        ts: 1_700_000_000_000 + seq as i64,
        state,
        platform: Platform::WechatPersonal,
        remote_conversation_id: "c1@chatroom".to_string(),
        remote_message_id: Some(format!("remote-{seq}")),
        idempotency_key: key.to_string(),
    }
}

#[test]
fn journal_append_replay_roundtrip() {
    let dir = tempfile::tempdir().unwrap();
    let j = CustodyJournal::open(dir.path().join("wechat")).unwrap();
    j.append(&entry(0, CustodyState::Queued, "k0")).unwrap();
    j.append(&entry(1, CustodyState::Sent, "k1")).unwrap();
    let replayed = j.replay().unwrap();
    assert_eq!(replayed.len(), 2);
    assert_eq!(replayed[0].idempotency_key, "k0");
    assert_eq!(replayed[1].state, CustodyState::Sent);
    assert_eq!(j.next_seq().unwrap(), 2);
}

#[test]
fn journal_completed_keys_drive_replay_safe_send() {
    let dir = tempfile::tempdir().unwrap();
    let j = CustodyJournal::open(dir.path().join("wechat")).unwrap();
    j.append(&entry(0, CustodyState::Queued, "k0")).unwrap();
    j.append(&entry(1, CustodyState::Sent, "k1")).unwrap();
    j.append(&entry(2, CustodyState::Acked, "k2")).unwrap();
    j.append(&entry(3, CustodyState::Failed, "k3")).unwrap();
    // Only Sent/Acked count as already-effected; Queued/Failed may be retried.
    assert!(!j.is_already_sent("k0").unwrap());
    assert!(j.is_already_sent("k1").unwrap());
    assert!(j.is_already_sent("k2").unwrap());
    assert!(!j.is_already_sent("k3").unwrap());
}

#[test]
fn journal_checkpoint_atomically_compacts() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("wechat");
    let j = CustodyJournal::open(root.clone()).unwrap();
    for i in 0..5 {
        j.append(&entry(i, CustodyState::Acked, &format!("k{i}")))
            .unwrap();
    }
    // Compact to just the last two entries.
    j.checkpoint(&[
        entry(3, CustodyState::Acked, "k3"),
        entry(4, CustodyState::Acked, "k4"),
    ])
    .unwrap();
    let replayed = j.replay().unwrap();
    assert_eq!(replayed.len(), 2);
    assert_eq!(replayed[0].seq, 3);
    // The temp file must not linger after an atomic rename.
    assert!(!root.join("custody.jsonl.tmp").exists());
}

#[test]
fn journal_replay_tolerates_torn_trailing_line() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("wechat");
    let j = CustodyJournal::open(root.clone()).unwrap();
    j.append(&entry(0, CustodyState::Sent, "k0")).unwrap();
    // Simulate a crash mid-append: a torn, unparseable trailing line.
    {
        use std::io::Write;
        let mut f = std::fs::OpenOptions::new()
            .append(true)
            .open(j.path())
            .unwrap();
        f.write_all(br#"{"seq":1,"state":"se"#).unwrap();
        f.flush().unwrap();
    }
    let replayed = j.replay().unwrap();
    assert_eq!(
        replayed.len(),
        1,
        "torn tail skipped, durable entry survives"
    );
    assert_eq!(replayed[0].idempotency_key, "k0");
}

#[cfg(unix)]
#[test]
fn journal_enforces_0600_file_and_0700_dir() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("wechat");
    let j = CustodyJournal::open(root.clone()).unwrap();
    j.append(&entry(0, CustodyState::Queued, "k0")).unwrap();
    let dir_mode = std::fs::metadata(&root).unwrap().permissions().mode() & 0o777;
    let file_mode = std::fs::metadata(j.path()).unwrap().permissions().mode() & 0o777;
    assert_eq!(dir_mode, 0o700, "custody dir must be 0700");
    assert_eq!(file_mode, 0o600, "custody.jsonl must be 0600");
}

// --- M8 reconnect-without-corruption (D.3.1 catch-up cursor + H.4 dedup + D7 journal) ---
//
// The runtime-level counterpart to the shared `reconnect` conformance family and
// `packages/core/test/reconnect-integrity.test.ts`: a bridge restart mid-stream
// must resume cleanly. The durable store carries the portal, the DEDUP-1 marks,
// the D.3.1 catch-up cursor and the FIFO outbox across the reopen; the custody
// journal keeps an already-effected outbound send replay-safe.
#[test]
fn reconnect_replay_is_idempotent_across_restart() {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("bridge.sqlite3");
    let db_str = db_path.to_str().unwrap().to_string();
    let journal_root = dir.path().join("wechat");

    // --- pre-disconnect -------------------------------------------------------
    {
        let s = SqliteMappingStore::open(&db_str).unwrap();
        s.upsert_portal(&portal("!reconnect:dom")).unwrap();

        let dedup = Deduper::new(&s);
        for (id, now) in [("m1", 1_000_i64), ("m2", 2_000)] {
            assert!(
                !dedup
                    .is_inbound_duplicate(Platform::WechatPersonal, id, now)
                    .unwrap(),
                "first delivery of {id} relays"
            );
            dedup
                .mark_inbound(Platform::WechatPersonal, id, now)
                .unwrap();
        }

        // D.3.1: the durable adapter cursor the reconnect resumes from.
        s.put_session(&SessionRow {
            platform: Platform::WechatPersonal,
            account_id: "acct".to_string(),
            state_json: r#"{"cursor":2000}"#.to_string(),
            updated_at: 2_000,
        })
        .unwrap();

        // Outbox FIFO enqueued before the disconnect.
        for (payload, created) in [("p1", 10_i64), ("p2", 20), ("p3", 30)] {
            s.outbox_enqueue(&OutboxEnqueue {
                platform: Platform::WechatPersonal,
                remote_conversation_id: "c1@chatroom".to_string(),
                payload_json: payload.to_string(),
                created_at: created,
                next_attempt_at: 0,
            })
            .unwrap();
        }

        // D7: an outbound send that reached the platform is journaled Sent; a
        //     queued-but-unsent one stays Queued (safe to re-drive on reconnect).
        let j = CustodyJournal::open(journal_root.clone()).unwrap();
        j.append(&entry(0, CustodyState::Sent, "k-sent")).unwrap();
        j.append(&entry(1, CustodyState::Queued, "k-queued"))
            .unwrap();
    } // store + journal dropped → the process "restarted"

    // --- reconnect after restart: reopen the SAME database + journal ----------
    {
        let s = SqliteMappingStore::open(&db_str).unwrap();
        let dedup = Deduper::new(&s);

        // The replayed backlog (m1, m2) is within TTL → DEDUP-1 drops it…
        assert!(
            dedup
                .is_inbound_duplicate(Platform::WechatPersonal, "m1", 3_000)
                .unwrap(),
            "replayed m1 dropped"
        );
        assert!(
            dedup
                .is_inbound_duplicate(Platform::WechatPersonal, "m2", 3_000)
                .unwrap(),
            "replayed m2 dropped"
        );
        // …while a genuinely new message is relayed exactly once.
        assert!(
            !dedup
                .is_inbound_duplicate(Platform::WechatPersonal, "m3", 3_000)
                .unwrap(),
            "new m3 relays"
        );

        // The portal was NOT duplicated by the replay.
        assert_eq!(s.portal_count().unwrap(), 1, "no portal duplication");

        // D.3.1: the catch-up cursor survived → resume, never re-fetch history.
        assert_eq!(
            s.get_session(Platform::WechatPersonal, "acct")
                .unwrap()
                .unwrap()
                .state_json,
            r#"{"cursor":2000}"#,
            "catch-up cursor survives the restart"
        );

        // The durable outbox still drains in per-conversation FIFO order.
        let due = s.outbox_due(1_000, 100).unwrap();
        let payloads: Vec<&str> = due.iter().map(|r| r.payload_json.as_str()).collect();
        assert_eq!(payloads, ["p1", "p2", "p3"], "outbox FIFO preserved");

        // D7 replay-safety: the reconnect re-drive does NOT re-send what already
        // reached the platform, but MAY retry the queued-unsent entry.
        let j = CustodyJournal::open(journal_root).unwrap();
        assert!(j.is_already_sent("k-sent").unwrap(), "Sent is replay-safe");
        assert!(
            !j.is_already_sent("k-queued").unwrap(),
            "Queued may be re-driven"
        );
        assert_eq!(j.next_seq().unwrap(), 2, "journal seq resumes after reopen");
    }
}
