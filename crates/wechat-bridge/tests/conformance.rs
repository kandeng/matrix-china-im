//! Cross-language conformance (DESIGN.md M.1, acceptance #9): the Rust core asserts
//! the SAME golden JSON fixtures as the TypeScript core
//! (`packages/core/test/conformance.test.ts`, `media.test.ts`, `card.test.ts`,
//! `media-failure.test.ts`, `conformance.extra.test.ts`). Byte-for-byte behavioural
//! parity keeps the two cores identical.

use std::fs;
use std::path::{Path, PathBuf};

use serde_json::Value;

use matrix_china_wechat::core::card::{normalize_rich_text, CardConfig, CardInput};
use matrix_china_wechat::core::consumer_semantics::{
    decide_relay, interpret_portal_state, ConsumerEvent, RelayContext,
};
use matrix_china_wechat::core::group_admission::{admit_group_message, Admission, AdmissionInput};
use matrix_china_wechat::core::ids::derive_is_group;
use matrix_china_wechat::core::media::{
    check_media_size, check_mime_allowed, coalesce_caption, default_media_config,
    msg_type_for_mime, parse_mxc, sniff_mime_type, transcode_decision, MediaConfig,
};
use matrix_china_wechat::core::media_failure::{resolve_media_failure, MediaFailureInput};
use matrix_china_wechat::core::metrics::{LabelValues, MetricDefinition, MetricsRegistry};
use matrix_china_wechat::core::pacing::{check_daily_cap, typing_delay, Mulberry32, PacingConfig};
use matrix_china_wechat::core::sanitize::{sanitize_remote_string, SanitizeOptions};
use matrix_china_wechat::core::sender_prefix::{
    format_outbound, resolve_sender_display_name, PrefixConfig, RoomMemberState,
};
use matrix_china_wechat::core::timestamps::{
    is_future_skew, resolve_inbound_timestamp, within_catchup_window, DEFAULT_TIMESTAMP_CONFIG,
};
use matrix_china_wechat::core::types::{GroupMode, Platform};
use matrix_china_wechat::persist::dedup::{DedupConfig, Deduper};
use matrix_china_wechat::persist::{MappingStore, OutboxEnqueue, PortalRow, SqliteMappingStore};

fn fixtures_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../packages/core/test/fixtures")
}

fn load_family(dir: &str) -> Vec<Value> {
    let p = fixtures_root().join(dir);
    if !p.exists() {
        return Vec::new();
    }
    let mut files: Vec<PathBuf> = fs::read_dir(&p)
        .unwrap_or_else(|e| panic!("read_dir {p:?}: {e}"))
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| p.extension().map(|x| x == "json").unwrap_or(false))
        .collect();
    files.sort();
    files
        .iter()
        .map(|f| {
            serde_json::from_str(&fs::read_to_string(f).unwrap_or_else(|e| panic!("{f:?}: {e}")))
                .unwrap_or_else(|e| panic!("parse {f:?}: {e}"))
        })
        .collect()
}

fn cases(file: &Value) -> &Vec<Value> {
    file["cases"].as_array().expect("cases array")
}

fn name(c: &Value) -> &str {
    c["name"].as_str().unwrap_or("<unnamed>")
}

fn hex_to_bytes(hex: &str) -> Vec<u8> {
    let clean: String = hex.chars().filter(|c| !c.is_whitespace()).collect();
    (0..clean.len() / 2)
        .map(|i| u8::from_str_radix(&clean[i * 2..i * 2 + 2], 16).expect("hex byte"))
        .collect()
}

fn sanitize_opts(o: &Value) -> SanitizeOptions {
    SanitizeOptions {
        max_length: o["maxLength"].as_u64().unwrap_or(100) as usize,
        guard_prefix: o["guardPrefix"].as_bool().unwrap_or(false),
        html_escape: o["htmlEscape"].as_bool().unwrap_or(false),
        empty_fallback: o["emptyFallback"].as_str().unwrap_or("").to_string(),
    }
}

fn media_cfg(c: &Value) -> MediaConfig {
    let mut cfg = default_media_config();
    if let Some(v) = c["maxBytes"].as_i64() {
        cfg.max_bytes = v;
    }
    if let Some(arr) = c["allowedMimes"].as_array() {
        cfg.allowed_mimes = arr
            .iter()
            .filter_map(|v| v.as_str().map(String::from))
            .collect();
    }
    if let Some(v) = c["mediaCaptionWindowMs"].as_i64() {
        cfg.media_caption_window_ms = v;
    }
    if let Some(v) = c["textMediaWindowMs"].as_i64() {
        cfg.text_media_window_ms = v;
    }
    cfg
}

#[test]
fn amss_sanitize_conformance() {
    for file in load_family("sanitize") {
        for c in cases(&file) {
            let got = sanitize_remote_string(
                c["input"].as_str().unwrap_or(""),
                &sanitize_opts(&c["options"]),
            );
            assert_eq!(got, c["expected"].as_str().unwrap(), "sanitize/{}", name(c));
        }
    }
}

#[test]
fn amss_group_admission_conformance() {
    for file in load_family("group-admission") {
        for c in cases(&file) {
            let inp = &c["input"];
            let input = AdmissionInput {
                is_group: inp["isGroup"].as_bool().unwrap(),
                capabilities_group: inp["capabilitiesGroup"].as_bool().unwrap(),
                mode: serde_json::from_value(inp["mode"].clone()).unwrap(),
                mentions_self: inp["mentionsSelf"].as_bool().unwrap(),
                quote_to_self: inp["quoteToSelf"].as_bool().unwrap(),
            };
            let got = admit_group_message(&input);
            let expected = &c["expected"];
            if expected["admit"].as_bool().unwrap() {
                assert_eq!(got, Admission::Admit, "group-admission/{}", name(c));
            } else {
                match &got {
                    Admission::Deny { reason } => assert_eq!(
                        *reason,
                        expected["reason"].as_str().unwrap(),
                        "group-admission/{}",
                        name(c)
                    ),
                    other => panic!("group-admission/{}: expected deny, got {other:?}", name(c)),
                }
            }
        }
    }
}

#[test]
fn amss_timestamps_conformance() {
    for file in load_family("timestamps") {
        for c in cases(&file) {
            let f = c["fn"].as_str().unwrap();
            let inp = &c["input"];
            match f {
                "resolveInboundTimestamp" => {
                    let got = resolve_inbound_timestamp(
                        inp["remoteCreatedAt"].as_f64(),
                        inp["localReceiveMs"].as_i64().unwrap(),
                    );
                    assert_eq!(
                        got,
                        c["expected"].as_i64().unwrap(),
                        "timestamps/{}",
                        name(c)
                    );
                }
                "isFutureSkew" => {
                    let got = is_future_skew(
                        inp["ts"].as_i64().unwrap(),
                        inp["nowMs"].as_i64().unwrap(),
                        DEFAULT_TIMESTAMP_CONFIG,
                    );
                    assert_eq!(
                        got,
                        c["expected"].as_bool().unwrap(),
                        "timestamps/{}",
                        name(c)
                    );
                }
                "withinCatchupWindow" => {
                    let got = within_catchup_window(
                        inp["ts"].as_i64().unwrap(),
                        inp["nowMs"].as_i64().unwrap(),
                        DEFAULT_TIMESTAMP_CONFIG,
                    );
                    assert_eq!(
                        got,
                        c["expected"].as_bool().unwrap(),
                        "timestamps/{}",
                        name(c)
                    );
                }
                other => panic!("unknown timestamps fn: {other}"),
            }
        }
    }
}

#[test]
fn amss_ids_conformance() {
    for file in load_family("ids") {
        for c in cases(&file) {
            let inp = &c["input"];
            let platform: Platform = serde_json::from_value(inp["platform"].clone()).unwrap();
            let got = derive_is_group(
                platform,
                inp["remoteConversationId"].as_str().unwrap(),
                inp["conversationType"].as_str(),
            );
            assert_eq!(got, c["expected"].as_bool().unwrap(), "ids/{}", name(c));
        }
    }
}

#[test]
fn amss_sender_prefix_conformance() {
    for file in load_family("sender-prefix") {
        for c in cases(&file) {
            let inp = &c["input"];
            let members: Vec<RoomMemberState> = inp["members"]
                .as_array()
                .map(|arr| {
                    arr.iter()
                        .map(|m| RoomMemberState {
                            mxid: m["mxid"].as_str().unwrap().to_string(),
                            display_name: m["displayName"].as_str().map(String::from),
                        })
                        .collect()
                })
                .unwrap_or_default();
            let cfgv = &inp["config"];
            let cfg = PrefixConfig {
                sender_prefix: cfgv["senderPrefix"].as_bool().unwrap(),
                platform_lacks_attribution: cfgv["platformLacksAttribution"].as_bool().unwrap(),
                max_length: cfgv["maxLength"].as_u64().unwrap() as usize,
            };
            let resolved = resolve_sender_display_name(
                inp["senderMxid"].as_str().unwrap(),
                &members,
                inp["profileDisplayName"].as_str(),
                cfg.max_length,
            );
            let got = format_outbound(
                inp["body"].as_str().unwrap(),
                &resolved,
                inp["isGroup"].as_bool().unwrap(),
                &cfg,
            );
            assert_eq!(
                got,
                c["expected"].as_str().unwrap(),
                "sender-prefix/{}",
                name(c)
            );
        }
    }
}

#[test]
fn amss_pacing_conformance() {
    for file in load_family("pacing") {
        let kind = file["kind"].as_str().unwrap();
        for c in cases(&file) {
            match kind {
                "delay" => {
                    let inp = &c["input"];
                    let pc = &inp["config"];
                    let cfg = PacingConfig {
                        ms_per_char: pc["msPerChar"].as_i64().unwrap(),
                        min_delay_ms: pc["minDelayMs"].as_i64().unwrap(),
                        max_delay_ms: pc["maxDelayMs"].as_i64().unwrap(),
                        daily_cap: 0,
                    };
                    let mut rng = Mulberry32::new(inp["seed"].as_u64().unwrap() as u32);
                    let d = typing_delay(inp["chars"].as_i64().unwrap(), &cfg, &mut rng);
                    let band = c["expected"]["band"].as_array().unwrap();
                    let lo = band[0].as_i64().unwrap();
                    let hi = band[1].as_i64().unwrap();
                    assert!(
                        d >= lo && d <= hi,
                        "pacing/delay/{}: {d} not in [{lo},{hi}]",
                        name(c)
                    );
                }
                _ => {
                    let inp = &c["input"];
                    let got = check_daily_cap(
                        inp["count"].as_i64().unwrap(),
                        inp["dailyCap"].as_i64().unwrap(),
                    );
                    assert_eq!(
                        serde_json::to_value(&got).unwrap(),
                        c["expected"],
                        "pacing/cap/{}",
                        name(c)
                    );
                }
            }
        }
    }
}

#[test]
fn amss_media_conformance() {
    for file in load_family("media") {
        let kind = file["kind"].as_str().unwrap();
        for c in cases(&file) {
            let inp = &c["input"];
            let label = format!("media/{kind}/{}", name(c));
            match kind {
                "mime-sniff" => {
                    let got = sniff_mime_type(&hex_to_bytes(inp["hex"].as_str().unwrap()));
                    assert_eq!(serde_json::to_value(got).unwrap(), c["expected"], "{label}");
                }
                "gate" => {
                    let cfg = media_cfg(&inp["config"]);
                    let size_gate = check_media_size(inp["size"].as_i64().unwrap(), &cfg);
                    let got = match &size_gate {
                        matrix_china_wechat::core::media::MediaGate::Ok { .. } => {
                            check_mime_allowed(inp["mime"].as_str(), &cfg)
                        }
                        _ => size_gate,
                    };
                    assert_eq!(
                        serde_json::to_value(&got).unwrap(),
                        c["expected"],
                        "{label}"
                    );
                }
                "msgtype" => {
                    let got = msg_type_for_mime(inp["mime"].as_str().unwrap());
                    assert_eq!(got, c["expected"].as_str().unwrap(), "{label}");
                }
                "mxc" => {
                    let got = parse_mxc(inp["uri"].as_str().unwrap());
                    assert_eq!(serde_json::to_value(got).unwrap(), c["expected"], "{label}");
                }
                "transcode" => {
                    let got = transcode_decision(inp["mime"].as_str().unwrap());
                    assert_eq!(
                        serde_json::to_value(&got).unwrap(),
                        c["expected"],
                        "{label}"
                    );
                }
                "coalesce" => {
                    let cfg = media_cfg(&inp["config"]);
                    let got = coalesce_caption(
                        inp["arrivalKind"].as_str().unwrap(),
                        inp["priorKind"].as_str().unwrap(),
                        inp["deltaMs"].as_i64().unwrap(),
                        &cfg,
                    );
                    assert_eq!(
                        serde_json::to_value(&got).unwrap(),
                        c["expected"],
                        "{label}"
                    );
                }
                other => panic!("unknown media fixture kind: {other}"),
            }
        }
    }
}

#[test]
fn amss_media_failure_conformance() {
    for file in load_family("media-failure") {
        for c in cases(&file) {
            let input: MediaFailureInput =
                serde_json::from_value(c["input"].clone()).expect("MediaFailureInput");
            let got = resolve_media_failure(&input);
            assert_eq!(
                serde_json::to_value(&got).unwrap(),
                c["expected"],
                "media-failure/{}",
                name(c)
            );
        }
    }
}

#[test]
fn amss_card_conformance() {
    for file in load_family("card") {
        for c in cases(&file) {
            let card: CardInput =
                serde_json::from_value(c["input"]["card"].clone()).expect("CardInput");
            let cfg: CardConfig =
                serde_json::from_value(c["input"]["config"].clone()).expect("CardConfig");
            let got = normalize_rich_text(&card, &cfg);
            assert_eq!(
                serde_json::to_value(&got).unwrap(),
                c["expected"],
                "card/{}",
                name(c)
            );
        }
    }
}

#[test]
fn amss_metrics_conformance() {
    for file in load_family("metrics") {
        for c in cases(&file) {
            let inp = &c["input"];
            let mut reg = MetricsRegistry::new();
            for d in inp["definitions"]
                .as_array()
                .map(Vec::as_slice)
                .unwrap_or(&[])
            {
                let def: MetricDefinition =
                    serde_json::from_value(d.clone()).expect("MetricDefinition");
                reg.define(def);
            }
            for o in inp["ops"].as_array().map(Vec::as_slice).unwrap_or(&[]) {
                let mut labels: LabelValues = LabelValues::new();
                if let Some(obj) = o["labels"].as_object() {
                    for (k, v) in obj {
                        labels.insert(k.clone(), v.as_str().unwrap_or("").to_string());
                    }
                }
                let name = o["name"].as_str().unwrap();
                match o["op"].as_str().unwrap() {
                    "inc" => {
                        let amount = o["amount"].as_f64().unwrap_or(1.0);
                        reg.inc(name, labels, amount);
                    }
                    "set" => {
                        let value = o["value"].as_f64().unwrap();
                        reg.set(name, labels, value);
                    }
                    other => panic!("unknown metrics op: {other}"),
                }
            }
            assert_eq!(
                reg.serialize(),
                c["expected"].as_str().unwrap(),
                "metrics/{}",
                name(c)
            );
        }
    }
}

#[test]
fn group_mode_deserializes() {
    // Sanity: the GroupMode/Platform serde projections round-trip the fixture spellings.
    let m: GroupMode = serde_json::from_str("\"mention-only\"").unwrap();
    assert_eq!(m, GroupMode::MentionOnly);
    let p: Platform = serde_json::from_str("\"wechat_personal\"").unwrap();
    assert_eq!(p, Platform::WechatPersonal);
}

// -- M7 consumer-semantics families (BACKFILL-* / NOTICE-* / PORTAL-STATE-*) -----
//
// The SAME golden vectors the TS core and the real DSH-Movie consumer assert
// (G.6 #6 two-sided): `backfill`/`notice` drive `decide_relay`, `portal-state`
// drives `interpret_portal_state`.

fn consumer_event(inp: &Value) -> ConsumerEvent {
    let ev = &inp["event"];
    ConsumerEvent {
        event_type: ev["type"].as_str().unwrap_or("").to_string(),
        content: ev["content"].clone(),
        origin_server_ts: ev["origin_server_ts"].as_i64(),
    }
}

fn relay_context(inp: &Value) -> RelayContext {
    RelayContext {
        bot_joined_at: inp["context"]["botJoinedAt"].as_i64(),
    }
}

fn assert_relay_family(dir: &str) {
    for file in load_family(dir) {
        for c in cases(&file) {
            let got = decide_relay(&consumer_event(&c["input"]), &relay_context(&c["input"]));
            assert_eq!(
                got.as_str(),
                c["expected"].as_str().unwrap(),
                "{dir}/{}",
                name(c)
            );
        }
    }
}

#[test]
fn amss_backfill_relay_conformance() {
    assert_relay_family("backfill");
}

#[test]
fn amss_notice_relay_conformance() {
    assert_relay_family("notice");
}

#[test]
fn amss_portal_state_conformance() {
    for file in load_family("portal-state") {
        for c in cases(&file) {
            let hint = interpret_portal_state(&c["input"]);
            let exp = &c["expected"];
            assert_eq!(
                hint.platform,
                exp["platform"].as_str().map(str::to_string),
                "portal-state/{}/platform",
                name(c)
            );
            assert_eq!(
                hint.remote_conversation_id,
                exp["remoteConversationId"].as_str().map(str::to_string),
                "portal-state/{}/remoteConversationId",
                name(c)
            );
            assert_eq!(
                hint.is_group,
                exp["isGroup"].as_bool(),
                "portal-state/{}/isGroup",
                name(c)
            );
            assert_eq!(
                hint.authoritative,
                exp["authoritative"].as_bool().unwrap(),
                "portal-state/{}/authoritative",
                name(c)
            );
        }
    }
}

// -- M8 reconnect-without-corruption family (DEDUP-1 / H.4 / D.3.1) -------------
//
// The SAME golden vectors the TS core asserts in `conformance.test.ts`: an ordered
// event stream driven through DEDUP-1 (inbound replay within TTL is dropped) +
// idempotent portal upsert + inbound mark, then a per-conversation FIFO outbox
// drain. Here it runs over the durable `SqliteMappingStore` (the TS side uses the
// in-memory reference store); both implement the identical `MappingStore` contract,
// so `relayed`/`dropped`/`portalCount`/`outboxOrder` match byte-for-byte.
#[test]
fn amss_reconnect_conformance() {
    for file in load_family("reconnect") {
        for c in cases(&file) {
            let inp = &c["input"];
            let platform: Platform = serde_json::from_value(inp["platform"].clone()).unwrap();
            let ttl_ms = inp["ttlMs"].as_i64().unwrap();
            let drain_now_ms = inp["drainNowMs"].as_i64().unwrap();
            let drain_limit = inp["drainLimit"].as_u64().unwrap() as usize;

            let store = SqliteMappingStore::in_memory().expect("open in-memory store");
            let dedup = Deduper::with_config(&store, DedupConfig { ttl_ms });

            let mut relayed: Vec<String> = Vec::new();
            let mut dropped: Vec<String> = Vec::new();
            for ev in inp["events"].as_array().expect("events") {
                let id = ev["remoteMessageId"].as_str().unwrap();
                let conv = ev["conversationId"].as_str().unwrap();
                let now_ms = ev["nowMs"].as_i64().unwrap();
                if dedup.is_inbound_duplicate(platform, id, now_ms).unwrap() {
                    dropped.push(id.to_string()); // DEDUP-1: replay swallowed
                    continue;
                }
                relayed.push(id.to_string());
                store
                    .upsert_portal(&PortalRow {
                        platform,
                        remote_conversation_id: conv.to_string(),
                        matrix_room_id: format!("!{conv}:localhost"),
                        created_at: now_ms,
                    })
                    .unwrap();
                dedup.mark_inbound(platform, id, now_ms).unwrap();
            }
            for o in inp["outbox"].as_array().expect("outbox") {
                let created_at = o["createdAt"].as_i64().unwrap();
                store
                    .outbox_enqueue(&OutboxEnqueue {
                        platform,
                        remote_conversation_id: o["conversationId"].as_str().unwrap().to_string(),
                        payload_json: o["payload"].as_str().unwrap().to_string(),
                        created_at,
                        next_attempt_at: created_at,
                    })
                    .unwrap();
            }
            let outbox_order: Vec<String> = store
                .outbox_due(drain_now_ms, drain_limit)
                .unwrap()
                .into_iter()
                .map(|r| r.payload_json)
                .collect();
            let portal_count = store.portal_count().unwrap();

            let exp = &c["expected"];
            let str_vec = |v: &Value| -> Vec<String> {
                v.as_array()
                    .unwrap()
                    .iter()
                    .map(|x| x.as_str().unwrap().to_string())
                    .collect()
            };
            assert_eq!(
                relayed,
                str_vec(&exp["relayed"]),
                "reconnect/{}/relayed",
                name(c)
            );
            assert_eq!(
                dropped,
                str_vec(&exp["dropped"]),
                "reconnect/{}/dropped",
                name(c)
            );
            assert_eq!(
                portal_count,
                exp["portalCount"].as_u64().unwrap() as usize,
                "reconnect/{}/portalCount",
                name(c)
            );
            assert_eq!(
                outbox_order,
                str_vec(&exp["outboxOrder"]),
                "reconnect/{}/outboxOrder",
                name(c)
            );
        }
    }
}
