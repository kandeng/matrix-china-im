//! Operator control & observability config (DESIGN.md I.1 / I.6 / I.11, M6).
//!
//! A single, shared, pure env loader for the cross-bridge M6 knobs — the same
//! names every bridge reads (`CONTROL_ROOM_*`, `METRICS_PROMETHEUS_ENABLED`,
//! `HEALTH_STALL_THRESHOLD_MS`) — so the TS boots (wecom/dingtalk) and the Rust
//! wechat-bridge all resolve the identical operator posture. This is the native
//! Rust projection of `packages/core/src/operator-config.ts`; kept in the core so
//! there is one source of truth and one place to hold TS↔Rust parity. Secrets
//! never appear here (I.3): these are room ids, MXIDs, power-level minimums, and
//! toggles.

use std::collections::HashMap;

use super::control_room::{default_control_room_authz, ControlRoomAuthz};

/// Default `/health` stall threshold (I.1).
pub const DEFAULT_HEALTH_STALL_THRESHOLD_MS: i64 = 60_000;

/// Environment variable names (unprefixed: shared by all three bridges).
pub mod env_names {
    /// Room ids where control commands are honored (comma-separated).
    pub const CONTROL_ROOM_IDS: &str = "CONTROL_ROOM_IDS";
    /// Operator MXID allowlist (comma-separated).
    pub const CONTROL_ROOM_ADMINS: &str = "CONTROL_ROOM_ADMINS";
    /// PL minimum for read/write commands (default 50).
    pub const CONTROL_ROOM_MIN_PL_WRITE: &str = "CONTROL_ROOM_MIN_PL_WRITE";
    /// PL minimum for destructive commands (default 100).
    pub const CONTROL_ROOM_MIN_PL_DESTRUCTIVE: &str = "CONTROL_ROOM_MIN_PL_DESTRUCTIVE";
    /// Serve `GET /metrics` (Prometheus text); defaults ON (I.6 Tier-2).
    pub const METRICS_PROMETHEUS_ENABLED: &str = "METRICS_PROMETHEUS_ENABLED";
    /// `/health` stall threshold in ms (default 60_000).
    pub const HEALTH_STALL_THRESHOLD_MS: &str = "HEALTH_STALL_THRESHOLD_MS";
}

use env_names::{
    CONTROL_ROOM_ADMINS, CONTROL_ROOM_IDS, CONTROL_ROOM_MIN_PL_DESTRUCTIVE,
    CONTROL_ROOM_MIN_PL_WRITE, HEALTH_STALL_THRESHOLD_MS, METRICS_PROMETHEUS_ENABLED,
};

/// The resolved M6 operator config for one bridge.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OperatorConfig {
    /// I.11 control-room authorization posture.
    pub authz: ControlRoomAuthz,
    /// I.6 Tier-2: serve `GET /metrics` (Prometheus text) on the loopback listener.
    pub metrics_prometheus_enabled: bool,
    /// I.1: `last_event_at` older than this + a failing probe ⇒ `stalled`.
    pub health_stall_threshold_ms: i64,
}

impl Default for OperatorConfig {
    /// Fail-closed defaults: no control rooms, no admins; Prometheus ON; the
    /// default stall threshold.
    fn default() -> Self {
        Self {
            authz: default_control_room_authz(),
            metrics_prometheus_enabled: true,
            health_stall_threshold_ms: DEFAULT_HEALTH_STALL_THRESHOLD_MS,
        }
    }
}

/// Truthy tokens (`1/true/yes/on`) ↔ falsy (`0/false/no/off`); anything else
/// (including unset/empty) falls back. Mirrors TS `envBool`.
fn env_bool(map: &HashMap<String, String>, key: &str, fallback: bool) -> bool {
    let Some(raw) = map.get(key) else {
        return fallback;
    };
    let v = raw.trim().to_ascii_lowercase();
    if v.is_empty() {
        return fallback;
    }
    match v.as_str() {
        "1" | "true" | "yes" | "on" => true,
        "0" | "false" | "no" | "off" => false,
        _ => fallback,
    }
}

/// Leading-integer parse mirroring JS `Number.parseInt(raw, 10)`: optional sign,
/// then the longest run of ASCII digits; trailing garbage is ignored. Returns
/// [`None`] when there are no leading digits (or on overflow) → caller falls back.
fn parse_int_leading(raw: &str) -> Option<i64> {
    let t = raw.trim();
    let bytes = t.as_bytes();
    let mut i = 0;
    if i < bytes.len() && (bytes[i] == b'+' || bytes[i] == b'-') {
        i += 1;
    }
    let digits_start = i;
    while i < bytes.len() && bytes[i].is_ascii_digit() {
        i += 1;
    }
    if i == digits_start {
        return None;
    }
    t[..i].parse::<i64>().ok()
}

/// Parse an int env var; unset or non-numeric falls back. Mirrors TS `envInt`.
fn env_int(map: &HashMap<String, String>, key: &str, fallback: i64) -> i64 {
    match map.get(key) {
        Some(raw) => parse_int_leading(raw).unwrap_or(fallback),
        None => fallback,
    }
}

/// Comma-split, trim, drop empties. Mirrors TS `envList`.
fn env_list(map: &HashMap<String, String>, key: &str) -> Vec<String> {
    let Some(raw) = map.get(key) else {
        return Vec::new();
    };
    raw.split(',')
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect()
}

/// Build the M6 operator config from an arbitrary key/value source, falling back
/// to the fail-closed defaults (no control rooms, no admins) for any unset/invalid
/// value. Pure: `vars` is injected so tests need no real process env. Prometheus
/// defaults ON in production (I.6 Tier-2), overridable via
/// `METRICS_PROMETHEUS_ENABLED`.
pub fn load_operator_config_from_map<I, K, V>(vars: I) -> OperatorConfig
where
    I: IntoIterator<Item = (K, V)>,
    K: Into<String>,
    V: Into<String>,
{
    let map: HashMap<String, String> = vars
        .into_iter()
        .map(|(k, v)| (k.into(), v.into()))
        .collect();
    let d = default_control_room_authz();
    OperatorConfig {
        authz: ControlRoomAuthz {
            control_room_ids: env_list(&map, CONTROL_ROOM_IDS),
            admins: env_list(&map, CONTROL_ROOM_ADMINS),
            min_pl_write: env_int(&map, CONTROL_ROOM_MIN_PL_WRITE, d.min_pl_write),
            min_pl_destructive: env_int(
                &map,
                CONTROL_ROOM_MIN_PL_DESTRUCTIVE,
                d.min_pl_destructive,
            ),
        },
        metrics_prometheus_enabled: env_bool(&map, METRICS_PROMETHEUS_ENABLED, true),
        health_stall_threshold_ms: env_int(
            &map,
            HEALTH_STALL_THRESHOLD_MS,
            DEFAULT_HEALTH_STALL_THRESHOLD_MS,
        ),
    }
}

/// Build the M6 operator config from the process environment.
pub fn load_operator_config_from_env() -> OperatorConfig {
    load_operator_config_from_map(std::env::vars())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn vars(v: Vec<(&str, &str)>) -> Vec<(String, String)> {
        v.into_iter()
            .map(|(k, val)| (k.to_string(), val.to_string()))
            .collect()
    }

    #[test]
    fn defaults_are_fail_closed_with_prometheus_on() {
        let cfg = load_operator_config_from_map(vars(vec![]));
        assert!(cfg.authz.control_room_ids.is_empty());
        assert!(cfg.authz.admins.is_empty());
        assert_eq!(cfg.authz.min_pl_write, 50);
        assert_eq!(cfg.authz.min_pl_destructive, 100);
        assert!(cfg.metrics_prometheus_enabled);
        assert_eq!(
            cfg.health_stall_threshold_ms,
            DEFAULT_HEALTH_STALL_THRESHOLD_MS
        );
    }

    #[test]
    fn lists_parse_and_trim_dropping_empties() {
        let cfg = load_operator_config_from_map(vars(vec![
            ("CONTROL_ROOM_IDS", "!a:localhost, !b:localhost ,"),
            ("CONTROL_ROOM_ADMINS", "@op:localhost,,@op2:localhost"),
        ]));
        assert_eq!(
            cfg.authz.control_room_ids,
            vec!["!a:localhost", "!b:localhost"]
        );
        assert_eq!(cfg.authz.admins, vec!["@op:localhost", "@op2:localhost"]);
    }

    #[test]
    fn ints_use_leading_parse_and_fallback_on_garbage() {
        let cfg = load_operator_config_from_map(vars(vec![
            ("CONTROL_ROOM_MIN_PL_WRITE", "75"),
            ("CONTROL_ROOM_MIN_PL_DESTRUCTIVE", "90abc"),
            ("HEALTH_STALL_THRESHOLD_MS", "nonsense"),
        ]));
        assert_eq!(cfg.authz.min_pl_write, 75);
        // parseInt-style: leading digits are honored, trailing garbage ignored.
        assert_eq!(cfg.authz.min_pl_destructive, 90);
        // No leading digits → fall back to the default.
        assert_eq!(
            cfg.health_stall_threshold_ms,
            DEFAULT_HEALTH_STALL_THRESHOLD_MS
        );
    }

    #[test]
    fn prometheus_toggle_honored_and_falls_back_on_invalid() {
        let off = load_operator_config_from_map(vars(vec![("METRICS_PROMETHEUS_ENABLED", "off")]));
        assert!(!off.metrics_prometheus_enabled);
        let invalid =
            load_operator_config_from_map(vars(vec![("METRICS_PROMETHEUS_ENABLED", "maybe")]));
        // Invalid → the default (ON) is retained.
        assert!(invalid.metrics_prometheus_enabled);
    }
}
