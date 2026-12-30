//! `/health` computation (DESIGN.md Part I.1). A native Rust projection of
//! `packages/core/src/health.ts`. Pure logic: folds per-adapter liveness +
//! Synapse/ffmpeg reachability into an operator-facing status.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use super::types::Platform;

/// Overall/adapter health state.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum HealthStatus {
    Ok,
    Degraded,
    Stalled,
}

impl HealthStatus {
    /// The wire/display string (`"ok"` / `"degraded"` / `"stalled"`).
    pub fn as_str(self) -> &'static str {
        match self {
            HealthStatus::Ok => "ok",
            HealthStatus::Degraded => "degraded",
            HealthStatus::Stalled => "stalled",
        }
    }
}

/// Per-adapter liveness inputs (I.1).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdapterHealthInput {
    pub connected: bool,
    /// Session expired / logged-out / kicked (D.3.1).
    #[serde(default)]
    pub logged_out: Option<bool>,
    /// ms since epoch of the last inbound event (I.1 lastEventAt).
    #[serde(default)]
    pub last_event_at: Option<i64>,
    #[serde(default)]
    pub last_error: Option<String>,
    pub accounts: i64,
    /// In-process auth/connection probe is failing (I.1 (2)).
    #[serde(default)]
    pub probe_failing: Option<bool>,
    #[serde(default)]
    pub cursor_lag: Option<i64>,
    #[serde(default)]
    pub outbox_depth: Option<i64>,
    #[serde(default)]
    pub inflight_jobs: Option<i64>,
}

/// Computed per-adapter health (optional metrics are `null` when absent).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdapterHealth {
    pub status: HealthStatus,
    pub connected: bool,
    pub logged_out: bool,
    pub last_event_at: Option<i64>,
    pub last_error: Option<String>,
    pub accounts: i64,
    pub cursor_lag: Option<i64>,
    pub outbox_depth: Option<i64>,
    pub inflight_jobs: Option<i64>,
}

/// Fold inputs for [`compute_health`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HealthInput {
    /// Synapse reachable/registered (I.2: `synapse:false` until connected).
    pub synapse: bool,
    /// ffmpeg present (I.4: false → transcode degrades, not fatal).
    pub ffmpeg: Option<bool>,
    pub now_ms: i64,
    /// `health_stall_threshold_ms`.
    pub stall_threshold_ms: i64,
    /// Per-adapter inputs, in operator-display order.
    pub adapters: Vec<(Platform, AdapterHealthInput)>,
}

/// The overall health report served by `/health`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HealthReport {
    pub status: HealthStatus,
    /// 200 when ok, 503 when degraded/stalled (I.1).
    pub http_status: u16,
    pub synapse: bool,
    pub ffmpeg: bool,
    pub adapters: BTreeMap<Platform, AdapterHealth>,
}

/// I.1: an adapter is `stalled` when NOT connected OR logged-out OR (`lastEventAt`
/// older than the threshold AND the probe is failing). Silence alone is never a
/// stall (WeChat is legitimately quiet).
pub fn compute_adapter_health(
    a: &AdapterHealthInput,
    now_ms: i64,
    stall_threshold_ms: i64,
) -> AdapterHealth {
    let stale = match a.last_event_at {
        Some(last) => now_ms - last > stall_threshold_ms && a.probe_failing == Some(true),
        None => false,
    };
    let stalled = !a.connected || a.logged_out == Some(true) || stale;
    AdapterHealth {
        status: if stalled {
            HealthStatus::Stalled
        } else {
            HealthStatus::Ok
        },
        connected: a.connected,
        logged_out: a.logged_out == Some(true),
        last_event_at: a.last_event_at,
        last_error: a.last_error.clone(),
        accounts: a.accounts,
        cursor_lag: a.cursor_lag,
        outbox_depth: a.outbox_depth,
        inflight_jobs: a.inflight_jobs,
    }
}

/// Fold every adapter + Synapse/ffmpeg into the overall report.
pub fn compute_health(input: &HealthInput) -> HealthReport {
    let mut adapters: BTreeMap<Platform, AdapterHealth> = BTreeMap::new();
    let mut any_stalled = false;
    for (platform, a) in &input.adapters {
        let h = compute_adapter_health(a, input.now_ms, input.stall_threshold_ms);
        if h.status == HealthStatus::Stalled {
            any_stalled = true;
        }
        adapters.insert(*platform, h);
    }
    let status = if any_stalled {
        HealthStatus::Stalled
    } else if !input.synapse {
        HealthStatus::Degraded
    } else {
        HealthStatus::Ok
    };
    HealthReport {
        http_status: if status == HealthStatus::Ok { 200 } else { 503 },
        status,
        synapse: input.synapse,
        ffmpeg: input.ffmpeg.unwrap_or(true),
        adapters,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: i64 = 1_000_000;
    const THRESHOLD: i64 = 30_000;

    fn input(adapters: Vec<(Platform, AdapterHealthInput)>) -> HealthInput {
        HealthInput {
            synapse: true,
            ffmpeg: Some(true),
            now_ms: NOW,
            stall_threshold_ms: THRESHOLD,
            adapters,
        }
    }

    #[test]
    fn ok_when_connected_with_fresh_event() {
        let h = compute_adapter_health(
            &AdapterHealthInput {
                connected: true,
                accounts: 1,
                last_event_at: Some(NOW - 1000),
                ..Default::default()
            },
            NOW,
            THRESHOLD,
        );
        assert_eq!(h.status, HealthStatus::Ok);
    }

    #[test]
    fn stalled_when_disconnected() {
        let h = compute_adapter_health(
            &AdapterHealthInput {
                connected: false,
                accounts: 0,
                ..Default::default()
            },
            NOW,
            THRESHOLD,
        );
        assert_eq!(h.status, HealthStatus::Stalled);
    }

    #[test]
    fn stalled_when_logged_out_even_if_connected() {
        let h = compute_adapter_health(
            &AdapterHealthInput {
                connected: true,
                logged_out: Some(true),
                accounts: 1,
                ..Default::default()
            },
            NOW,
            THRESHOLD,
        );
        assert_eq!(h.status, HealthStatus::Stalled);
        assert!(h.logged_out);
    }

    #[test]
    fn silence_alone_is_not_a_stall() {
        let h = compute_adapter_health(
            &AdapterHealthInput {
                connected: true,
                accounts: 1,
                last_event_at: Some(NOW - THRESHOLD * 10),
                probe_failing: Some(false),
                ..Default::default()
            },
            NOW,
            THRESHOLD,
        );
        assert_eq!(h.status, HealthStatus::Ok);
    }

    #[test]
    fn stalled_when_stale_and_probe_failing() {
        let h = compute_adapter_health(
            &AdapterHealthInput {
                connected: true,
                accounts: 1,
                last_event_at: Some(NOW - THRESHOLD * 10),
                probe_failing: Some(true),
                ..Default::default()
            },
            NOW,
            THRESHOLD,
        );
        assert_eq!(h.status, HealthStatus::Stalled);
    }

    #[test]
    fn exposes_optional_metrics_as_none_when_absent() {
        let h = compute_adapter_health(
            &AdapterHealthInput {
                connected: true,
                accounts: 2,
                ..Default::default()
            },
            NOW,
            THRESHOLD,
        );
        assert!(h.cursor_lag.is_none());
        assert!(h.outbox_depth.is_none());
        assert!(h.inflight_jobs.is_none());
        assert!(h.last_event_at.is_none());
    }

    #[test]
    fn overall_ok_http_200() {
        let r = compute_health(&input(vec![(
            Platform::Dingtalk,
            AdapterHealthInput {
                connected: true,
                accounts: 1,
                last_event_at: Some(NOW),
                ..Default::default()
            },
        )]));
        assert_eq!(r.status, HealthStatus::Ok);
        assert_eq!(r.http_status, 200);
    }

    #[test]
    fn degraded_http_503_when_synapse_down() {
        let mut i = input(vec![(
            Platform::Dingtalk,
            AdapterHealthInput {
                connected: true,
                accounts: 1,
                ..Default::default()
            },
        )]);
        i.synapse = false;
        let r = compute_health(&i);
        assert_eq!(r.status, HealthStatus::Degraded);
        assert_eq!(r.http_status, 503);
        assert!(!r.synapse);
    }

    #[test]
    fn stalled_http_503_when_any_adapter_stalls() {
        let mut i = input(vec![
            (
                Platform::Dingtalk,
                AdapterHealthInput {
                    connected: true,
                    accounts: 1,
                    ..Default::default()
                },
            ),
            (
                Platform::Wecom,
                AdapterHealthInput {
                    connected: false,
                    accounts: 0,
                    ..Default::default()
                },
            ),
        ]);
        i.synapse = false;
        let r = compute_health(&i);
        assert_eq!(r.status, HealthStatus::Stalled);
        assert_eq!(r.http_status, 503);
    }

    #[test]
    fn ffmpeg_false_does_not_by_itself_degrade() {
        let mut i = input(vec![(
            Platform::Dingtalk,
            AdapterHealthInput {
                connected: true,
                accounts: 1,
                ..Default::default()
            },
        )]);
        i.ffmpeg = Some(false);
        let r = compute_health(&i);
        assert_eq!(r.status, HealthStatus::Ok);
        assert!(!r.ffmpeg);
    }

    #[test]
    fn ffmpeg_defaults_true_and_empty_adapters() {
        let r = compute_health(&HealthInput {
            synapse: true,
            ffmpeg: None,
            now_ms: NOW,
            stall_threshold_ms: THRESHOLD,
            adapters: vec![],
        });
        assert!(r.ffmpeg);
        assert!(r.adapters.is_empty());
    }
}
