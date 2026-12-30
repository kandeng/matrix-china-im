//! Minimal Matrix appservice transaction wire types (DESIGN.md E.1 fallback).
//!
//! `matrix-sdk-appservice` is UNPUBLISHED, so the receiver is hand-rolled over
//! `axum`. These hand-rolled `serde` structs (rather than `ruma`) cover only what
//! the outbound filter + echo guard + dispatch need (Part G.2), keeping the layer
//! small, dependency-light, and hermetically testable.

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// A single event Synapse pushes inside an appservice transaction.
///
/// Field names match the Matrix client-server wire format exactly
/// (`type`, `room_id`, `sender`, `event_id`, `content`, `origin_server_ts`,
/// and the optional `state_key` present only on state events).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MatrixEvent {
    pub event_id: String,
    #[serde(rename = "type")]
    pub event_type: String,
    pub room_id: String,
    pub sender: String,
    /// Present only on state events (`m.room.member`, portal state, ...).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state_key: Option<String>,
    #[serde(default)]
    pub content: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin_server_ts: Option<i64>,
}

impl MatrixEvent {
    /// The `m.room.message` `msgtype` (`content.msgtype`), if any.
    pub fn msgtype(&self) -> Option<&str> {
        self.content.get("msgtype").and_then(Value::as_str)
    }

    /// The `m.room.message` text body (`content.body`), if any.
    pub fn body(&self) -> Option<&str> {
        self.content.get("body").and_then(Value::as_str)
    }

    /// Is this a timeline `m.room.message` (not a state event)? G.2 step 2 keeps
    /// only these.
    pub fn is_room_message(&self) -> bool {
        self.event_type == "m.room.message" && self.state_key.is_none()
    }
}

/// The `PUT /_matrix/app/v1/transactions/{txnId}` request body.
///
/// `events` defaults to empty so a `{}` transaction (Synapse heartbeat with no
/// events) deserializes cleanly and is a no-op.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct AppserviceTransaction {
    #[serde(default)]
    pub events: Vec<MatrixEvent>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn deserializes_a_room_message() {
        let raw = json!({
            "events": [{
                "event_id": "$abc",
                "type": "m.room.message",
                "room_id": "!room:localhost",
                "sender": "@alice:localhost",
                "content": { "msgtype": "m.text", "body": "hello" },
                "origin_server_ts": 1_700_000_000_000i64
            }]
        });
        let txn: AppserviceTransaction = serde_json::from_value(raw).unwrap();
        assert_eq!(txn.events.len(), 1);
        let ev = &txn.events[0];
        assert_eq!(ev.event_type, "m.room.message");
        assert_eq!(ev.msgtype(), Some("m.text"));
        assert_eq!(ev.body(), Some("hello"));
        assert!(ev.is_room_message());
        assert_eq!(ev.origin_server_ts, Some(1_700_000_000_000));
    }

    #[test]
    fn empty_transaction_defaults_to_no_events() {
        let txn: AppserviceTransaction = serde_json::from_str("{}").unwrap();
        assert!(txn.events.is_empty());
    }

    #[test]
    fn state_event_is_not_a_room_message() {
        let raw = json!({
            "event_id": "$s1",
            "type": "m.room.message",
            "room_id": "!room:localhost",
            "sender": "@alice:localhost",
            "state_key": "",
            "content": {}
        });
        let ev: MatrixEvent = serde_json::from_value(raw).unwrap();
        assert!(!ev.is_room_message());
        assert_eq!(ev.state_key.as_deref(), Some(""));
    }
}
