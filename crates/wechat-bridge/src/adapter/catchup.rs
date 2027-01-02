//! The 15-minute catch-up window (design.md D.3.1, AMSS TS-3/TS-4).
//!
//! `daemon.mjs` tags each inbound event with `origin: live|catchup` and, on
//! reconnect, replays only the last `CATCHUP_MS = 15min`. That behaviour is
//! re-implemented here in pure Rust: [`catchup_cursor_ms`] is the replay cursor to
//! request from, and [`decide_catchup`] admits/drops a single event and tags its
//! [`EventOrigin`]. Hermetic — no backend, no clock (callers pass `now_ms`).

use serde::{Deserialize, Serialize};

use crate::core::timestamps::{is_future_skew, TimestampConfig};

/// How an event reached the bridge (mirrors `origin: live|catchup`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EventOrigin {
    /// Delivered on the live stream.
    Live,
    /// Replayed from the catch-up window after a (re)connect.
    Catchup,
}

impl EventOrigin {
    /// The stable wire string (`"live"` / `"catchup"`).
    pub fn as_str(self) -> &'static str {
        match self {
            EventOrigin::Live => "live",
            EventOrigin::Catchup => "catchup",
        }
    }
}

/// The verdict for one inbound event during (re)connect processing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CatchupDecision {
    /// Admit the event, tagged with its origin.
    Admit { origin: EventOrigin },
    /// Older than the catch-up window → drop (never backfilled, D.1).
    DropStale,
    /// Unacceptably far in the future (TS-3) → drop.
    DropFutureSkew,
}

/// The replay cursor: request events at or after `now - window` on reconnect.
pub fn catchup_cursor_ms(now_ms: i64, cfg: TimestampConfig) -> i64 {
    now_ms - cfg.catchup_window_ms
}

/// Decide whether a single event with timestamp `ts` is admitted, and its origin.
///
/// `from_replay` is true when the event arrived from the backend's catch-up replay
/// (→ [`EventOrigin::Catchup`]) rather than the live stream (→ [`EventOrigin::Live`]).
/// Both paths share the same bounds: reject future skew (TS-3) and anything older
/// than the window (TS-4 / D.1 "missed, not backfilled").
pub fn decide_catchup(
    ts: i64,
    now_ms: i64,
    cfg: TimestampConfig,
    from_replay: bool,
) -> CatchupDecision {
    if is_future_skew(ts, now_ms, cfg) {
        return CatchupDecision::DropFutureSkew;
    }
    if ts < catchup_cursor_ms(now_ms, cfg) {
        return CatchupDecision::DropStale;
    }
    CatchupDecision::Admit {
        origin: if from_replay {
            EventOrigin::Catchup
        } else {
            EventOrigin::Live
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::timestamps::DEFAULT_TIMESTAMP_CONFIG;

    const CFG: TimestampConfig = DEFAULT_TIMESTAMP_CONFIG;
    const NOW: i64 = 1_700_000_000_000;
    const WINDOW: i64 = 15 * 60_000;

    #[test]
    fn cursor_is_now_minus_window() {
        assert_eq!(catchup_cursor_ms(NOW, CFG), NOW - WINDOW);
    }

    #[test]
    fn live_recent_event_admits_as_live() {
        assert_eq!(
            decide_catchup(NOW - 1_000, NOW, CFG, false),
            CatchupDecision::Admit {
                origin: EventOrigin::Live
            }
        );
    }

    #[test]
    fn replayed_event_within_window_admits_as_catchup() {
        assert_eq!(
            decide_catchup(NOW - WINDOW + 1, NOW, CFG, true),
            CatchupDecision::Admit {
                origin: EventOrigin::Catchup
            }
        );
    }

    #[test]
    fn stale_event_is_dropped() {
        assert_eq!(
            decide_catchup(NOW - WINDOW - 1, NOW, CFG, true),
            CatchupDecision::DropStale
        );
    }

    #[test]
    fn future_skew_is_dropped() {
        assert_eq!(
            decide_catchup(NOW + CFG.max_future_skew_ms + 1, NOW, CFG, false),
            CatchupDecision::DropFutureSkew
        );
    }

    #[test]
    fn origin_wire_strings_match_daemon() {
        assert_eq!(EventOrigin::Live.as_str(), "live");
        assert_eq!(EventOrigin::Catchup.as_str(), "catchup");
        assert_eq!(
            serde_json::to_string(&EventOrigin::Catchup).unwrap(),
            "\"catchup\""
        );
    }
}
