//! Consumer-facing AMSS reference semantics (DESIGN.md Part J / G.6, AMSS
//! `BACKFILL-*` / `NOTICE-*` / `PORTAL-STATE-*`, M7). A native Rust projection of
//! `packages/core/src/consumer-semantics.ts`.
//!
//! This module is the **single source of truth** (Rust twin) for how a downstream
//! consumer (DSH-Movie) MUST treat the events a bridge portal emits. Every
//! function is pure and deterministic, so the SAME golden vectors under
//! `packages/core/test/fixtures/{backfill,notice,portal-state}` are asserted three
//! ways and stay behaviourally identical:
//!   1. the TS core conformance suite,
//!   2. this Rust core (`tests/conformance.rs`), and
//!   3. the real consumer contract-test in `dsh_movie` (G.6 #6 two-sided).
//!
//! Two concerns:
//!  - the **BACKFILL-1 marker** (`im.matrix_china.backfill: true`) + a tagging
//!    helper. The marker plumbing lives here; the default-off `backfill_on_create`
//!    *producer* (the emit path that would stamp historical events) is **DEFERRED**
//!    per the M7 plan — only the marker + the consumer-side decision are built now.
//!  - the **relay decision** ([`decide_relay`]) and the **portal-state hint**
//!    interpretation ([`interpret_portal_state`]): the loop-prevention +
//!    freshness-gate + neutrality rules a consumer applies to a portal event.

use serde_json::{Map, Value};

/// BACKFILL-1: the content marker stamping a historical (backfilled) event.
pub const BACKFILL_MARKER: &str = "im.matrix_china.backfill";

/// PORTAL-STATE-1: the best-effort portal hint state event type (`state_key` "").
pub const PORTAL_STATE_EVENT_TYPE: &str = "im.matrix_china.portal";

/// The msgtypes a consumer relays (m.text + the media envelope; NOTICE-2 excludes m.notice).
pub const RELAYABLE_MSGTYPES: [&str; 5] = ["m.text", "m.image", "m.video", "m.audio", "m.file"];

// ---------------------------------------------------------------------------
// BACKFILL-1 marker tagging helpers (producer plumbing; emit path DEFERRED).
// ---------------------------------------------------------------------------

/// BACKFILL-1: stamp an event content as a backfill (historical, never-a-turn)
/// event. Returns a NEW value (never mutates the input). Pure tagging helper for
/// the (deferred) `backfill_on_create` producer; kept here so the marker shape is
/// defined in exactly one place and asserted by the shared fixtures. A non-object
/// input degrades to a bare `{ marker: true }` object.
pub fn mark_backfill(content: &Value) -> Value {
    let mut map = match content {
        Value::Object(m) => m.clone(),
        _ => Map::new(),
    };
    map.insert(BACKFILL_MARKER.to_string(), Value::Bool(true));
    Value::Object(map)
}

/// True when an event content carries the BACKFILL-1 marker set truthy (`=== true`).
/// Non-object content, an absent marker, or a non-boolean value are all `false`.
pub fn is_backfill(content: &Value) -> bool {
    content.get(BACKFILL_MARKER) == Some(&Value::Bool(true))
}

// ---------------------------------------------------------------------------
// The consumer relay decision (BACKFILL-1/2/4, NOTICE-2/3).
// ---------------------------------------------------------------------------

/// A consumer-facing Matrix timeline event (the slice the relay decision needs).
#[derive(Debug, Clone, PartialEq)]
pub struct ConsumerEvent {
    /// Event type (`m.room.message`, `m.room.member`, `im.matrix_china.portal`, ...).
    pub event_type: String,
    /// Event content (msgtype, body, the BACKFILL-1 marker, ...).
    pub content: Value,
    /// Historical `origin_server_ts` (BACKFILL-3/4 freshness gate); may be absent.
    pub origin_server_ts: Option<i64>,
}

/// Context the freshness gate (BACKFILL-4) needs: when the bot joined the room.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RelayContext {
    /// The `origin_server_ts` of the consumer bot's own join into the room. When
    /// set, an event predating it is stale (BACKFILL-4 stripped-marker fallback).
    /// `None` = join time unknown → the freshness gate is not applied.
    pub bot_joined_at: Option<i64>,
}

/// Why a consumer relayed or ignored an event (the shared decision vocabulary).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RelayDecision {
    Relay,
    IgnoreNonMessage,
    IgnoreBackfill,
    IgnoreNotice,
    IgnoreMsgtype,
    IgnoreStale,
    IgnoreEmpty,
}

impl RelayDecision {
    /// The stable wire spelling asserted by the shared fixtures.
    pub fn as_str(self) -> &'static str {
        match self {
            RelayDecision::Relay => "relay",
            RelayDecision::IgnoreNonMessage => "ignore_non_message",
            RelayDecision::IgnoreBackfill => "ignore_backfill",
            RelayDecision::IgnoreNotice => "ignore_notice",
            RelayDecision::IgnoreMsgtype => "ignore_msgtype",
            RelayDecision::IgnoreStale => "ignore_stale",
            RelayDecision::IgnoreEmpty => "ignore_empty",
        }
    }
}

/// The AMSS consumer relay decision for one portal event. Order is normative:
///  1. non-`m.room.message` → never a turn;
///  2. **BACKFILL-1/2**: the backfill marker → delivered-but-never-a-turn;
///  3. **NOTICE-2/3**: `m.notice` → ignored (loop prevention);
///  4. a msgtype outside [`RELAYABLE_MSGTYPES`] → ignored;
///  5. **BACKFILL-4**: the freshness gate — an event predating the bot's join is
///     stale (the stripped-marker fallback; also catches a marker-less replay);
///  6. an `m.text` with an empty body → ignored (media may carry an empty caption);
///  7. otherwise → relay.
///
/// Pure and total: no I/O, no clock — the caller supplies `origin_server_ts` and
/// the bot-join context, so the same vectors run in TS, Rust, and the consumer.
pub fn decide_relay(event: &ConsumerEvent, context: &RelayContext) -> RelayDecision {
    if event.event_type != "m.room.message" {
        return RelayDecision::IgnoreNonMessage;
    }

    if is_backfill(&event.content) {
        return RelayDecision::IgnoreBackfill;
    }

    let msgtype = event.content.get("msgtype").and_then(Value::as_str);
    if msgtype == Some("m.notice") {
        return RelayDecision::IgnoreNotice;
    }
    let msgtype = match msgtype {
        Some(m) if RELAYABLE_MSGTYPES.contains(&m) => m,
        _ => return RelayDecision::IgnoreMsgtype,
    };

    // BACKFILL-4 freshness gate (only when the bot-join time is known).
    if let (Some(joined), Some(ts)) = (context.bot_joined_at, event.origin_server_ts) {
        if ts < joined {
            return RelayDecision::IgnoreStale;
        }
    }

    // A text turn needs a non-empty body; media is relayed even with no caption.
    if msgtype == "m.text" {
        let body = event
            .content
            .get("body")
            .and_then(Value::as_str)
            .unwrap_or("");
        if body.trim().is_empty() {
            return RelayDecision::IgnoreEmpty;
        }
    }

    RelayDecision::Relay
}

// ---------------------------------------------------------------------------
// The portal-state hint interpretation (PORTAL-STATE-1/2/3/4).
// ---------------------------------------------------------------------------

/// The consumer's normalized view of an `im.matrix_china.portal` hint. It is
/// **never** routing truth (PORTAL-STATE-1): `authoritative` is always `false`,
/// and every field degrades to `None` when absent, `null`, or malformed/tampered
/// (PORTAL-STATE-3 neutrality default + PORTAL-STATE-4 tamper degrade-safe).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PortalHint {
    /// PORTAL-STATE-2: `None` under `neutral_room_names` (opacity mode).
    pub platform: Option<String>,
    pub remote_conversation_id: Option<String>,
    pub is_group: Option<bool>,
    /// PORTAL-STATE-1: a hint, not routing truth — always `false`.
    pub authoritative: bool,
}

/// The all-null neutrality default (PORTAL-STATE-3: absent / `null` content).
pub const NEUTRAL_PORTAL_HINT: PortalHint = PortalHint {
    platform: None,
    remote_conversation_id: None,
    is_group: None,
    authoritative: false,
};

/// Interpret a portal-state event's content as a best-effort hint. Pure + total:
/// a non-object, `null`, or tampered/malformed content (PORTAL-STATE-4) yields the
/// neutral default rather than panicking or trusting bad values; well-typed fields
/// are read, everything else stays `None`. The result is NEVER authoritative
/// (PORTAL-STATE-1) — routing truth is the store bijection (ID-4), not this hint.
pub fn interpret_portal_state(content: &Value) -> PortalHint {
    let obj = match content.as_object() {
        Some(o) => o,
        None => return NEUTRAL_PORTAL_HINT,
    };
    let platform = obj
        .get("platform")
        .and_then(Value::as_str)
        .map(str::to_string);
    let remote_conversation_id = obj
        .get("remote_conversation_id")
        .and_then(Value::as_str)
        .map(str::to_string);
    let is_group = obj.get("is_group").and_then(Value::as_bool);
    PortalHint {
        platform,
        remote_conversation_id,
        is_group,
        authoritative: false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn msg(content: Value, ts: Option<i64>) -> ConsumerEvent {
        ConsumerEvent {
            event_type: "m.room.message".to_string(),
            content,
            origin_server_ts: ts,
        }
    }

    #[test]
    fn marker_round_trips() {
        let marked = mark_backfill(&json!({ "msgtype": "m.text", "body": "hi" }));
        assert!(is_backfill(&marked));
        assert_eq!(marked["msgtype"], "m.text");
        // The input is never mutated; a fresh object carries only the marker.
        assert!(!is_backfill(&json!({ "msgtype": "m.text" })));
        assert!(is_backfill(&mark_backfill(&json!(null))));
    }

    #[test]
    fn non_message_is_never_a_turn() {
        let ev = ConsumerEvent {
            event_type: "im.matrix_china.portal".to_string(),
            content: json!({}),
            origin_server_ts: None,
        };
        assert_eq!(
            decide_relay(&ev, &RelayContext::default()).as_str(),
            "ignore_non_message"
        );
    }

    #[test]
    fn backfill_marker_wins_over_freshness() {
        let ev = msg(
            json!({ "msgtype": "m.text", "body": "old", BACKFILL_MARKER: true }),
            Some(500),
        );
        let ctx = RelayContext {
            bot_joined_at: Some(1000),
        };
        assert_eq!(decide_relay(&ev, &ctx).as_str(), "ignore_backfill");
    }

    #[test]
    fn notice_is_ignored_even_when_fresh() {
        let ev = msg(
            json!({ "msgtype": "m.notice", "body": "system" }),
            Some(5000),
        );
        let ctx = RelayContext {
            bot_joined_at: Some(1000),
        };
        assert_eq!(decide_relay(&ev, &ctx).as_str(), "ignore_notice");
    }

    #[test]
    fn unsupported_msgtype_ignored() {
        let ev = msg(json!({ "msgtype": "m.location", "body": "x" }), None);
        assert_eq!(
            decide_relay(&ev, &RelayContext::default()).as_str(),
            "ignore_msgtype"
        );
    }

    #[test]
    fn stripped_marker_falls_back_to_freshness_gate() {
        let ctx = RelayContext {
            bot_joined_at: Some(1000),
        };
        let stale = msg(json!({ "msgtype": "m.text", "body": "old" }), Some(500));
        assert_eq!(decide_relay(&stale, &ctx).as_str(), "ignore_stale");
        let fresh = msg(json!({ "msgtype": "m.text", "body": "new" }), Some(2000));
        assert_eq!(decide_relay(&fresh, &ctx).as_str(), "relay");
    }

    #[test]
    fn freshness_gate_skipped_when_join_unknown() {
        let ev = msg(
            json!({ "msgtype": "m.text", "body": "no join ctx" }),
            Some(500),
        );
        assert_eq!(
            decide_relay(&ev, &RelayContext::default()).as_str(),
            "relay"
        );
    }

    #[test]
    fn empty_text_ignored_but_empty_media_relays() {
        let blank = msg(json!({ "msgtype": "m.text", "body": "   " }), None);
        assert_eq!(
            decide_relay(&blank, &RelayContext::default()).as_str(),
            "ignore_empty"
        );
        let media = msg(
            json!({ "msgtype": "m.image", "body": "", "url": "mxc://x/y" }),
            None,
        );
        assert_eq!(
            decide_relay(&media, &RelayContext::default()).as_str(),
            "relay"
        );
    }

    #[test]
    fn portal_hint_is_never_authoritative() {
        let hint = interpret_portal_state(&json!({
            "platform": "WeCom", "remote_conversation_id": "conv1", "is_group": false
        }));
        assert_eq!(
            hint,
            PortalHint {
                platform: Some("WeCom".to_string()),
                remote_conversation_id: Some("conv1".to_string()),
                is_group: Some(false),
                authoritative: false,
            }
        );
    }

    #[test]
    fn portal_hint_degrades_on_tamper_or_null() {
        assert_eq!(interpret_portal_state(&json!(null)), NEUTRAL_PORTAL_HINT);
        assert_eq!(interpret_portal_state(&json!("nope")), NEUTRAL_PORTAL_HINT);
        // Partial tamper keeps only the well-typed fields.
        let hint = interpret_portal_state(&json!({
            "platform": "WeCom", "remote_conversation_id": "conv1", "is_group": "nope"
        }));
        assert_eq!(hint.platform.as_deref(), Some("WeCom"));
        assert_eq!(hint.remote_conversation_id.as_deref(), Some("conv1"));
        assert_eq!(hint.is_group, None);
        assert!(!hint.authoritative);
    }
}
