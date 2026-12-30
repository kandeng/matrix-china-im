//! AMSS TS-* : timestamps and ordering. All values are ms since epoch UTC (TS-1).
//! Mirrors `packages/core/src/timestamps.ts`.

/// TS-3/TS-4 thresholds.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TimestampConfig {
    /// TS-3 future-skew rejection threshold.
    pub max_future_skew_ms: i64,
    /// TS-4 catch-up window on (re)connect.
    pub catchup_window_ms: i64,
}

/// +60 s future skew (TS-3); 15 min catch-up window (TS-4).
pub const DEFAULT_TIMESTAMP_CONFIG: TimestampConfig = TimestampConfig {
    max_future_skew_ms: 60_000,
    catchup_window_ms: 15 * 60_000,
};

/// TS-2: prefer a valid (finite) remote `createdAt`, else the local receive time.
pub fn resolve_inbound_timestamp(remote_created_at: Option<f64>, local_receive_ms: i64) -> i64 {
    match remote_created_at {
        Some(x) if x.is_finite() => x as i64,
        _ => local_receive_ms,
    }
}

/// TS-3: true when the event is unacceptably far in the future.
pub fn is_future_skew(ts: i64, now_ms: i64, cfg: TimestampConfig) -> bool {
    ts > now_ms + cfg.max_future_skew_ms
}

/// TS-4: true when the event falls inside the catch-up window.
pub fn within_catchup_window(ts: i64, now_ms: i64, cfg: TimestampConfig) -> bool {
    ts >= now_ms - cfg.catchup_window_ms && ts <= now_ms + cfg.max_future_skew_ms
}

/// An event that can be ordered within a conversation (TS-5).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Orderable {
    pub timestamp: i64,
    pub remote_message_id: String,
}

/// TS-5: per-conversation ordering; ties broken by `remoteMessageId`.
pub fn compare_conversation_order(a: &Orderable, b: &Orderable) -> i64 {
    if a.timestamp != b.timestamp {
        return a.timestamp - b.timestamp;
    }
    if a.remote_message_id < b.remote_message_id {
        return -1;
    }
    if a.remote_message_id > b.remote_message_id {
        return 1;
    }
    0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolve_prefers_finite_remote() {
        assert_eq!(resolve_inbound_timestamp(Some(1000.0), 2000), 1000);
        assert_eq!(resolve_inbound_timestamp(None, 2000), 2000);
        assert_eq!(resolve_inbound_timestamp(Some(f64::NAN), 2000), 2000);
    }

    #[test]
    fn skew_and_catchup_use_defaults() {
        let c = DEFAULT_TIMESTAMP_CONFIG;
        assert!(is_future_skew(161_000, 100_000, c));
        assert!(!is_future_skew(150_000, 100_000, c));
        assert!(within_catchup_window(1000, 100_000, c));
        assert!(!within_catchup_window(1, 1_000_000, c));
    }
}
