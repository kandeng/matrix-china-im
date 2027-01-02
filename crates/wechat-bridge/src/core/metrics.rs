//! Tier-2 metrics registry + Prometheus text serializer (design.md Part I.6).
//! A native Rust projection of `packages/core/src/metrics.ts`.
//!
//! Dependency-free by design: the SAME byte-level text format is shared with the
//! TypeScript core and held to it by the golden fixtures under
//! `packages/core/test/fixtures/metrics/*.json` (asserted by
//! `tests/conformance.rs`). Determinism rules (both languages MUST agree):
//!   - metrics are emitted in DEFINITION order;
//!   - within a metric, samples are sorted by their rendered label string;
//!   - label names inside a sample are sorted alphabetically;
//!   - integer values render without a fractional part, non-integers via the
//!     shortest round-trip decimal (fixtures stick to values both langs agree on).
//!
//! Tier-1 (always-on structured-log counters/gauges) is a runtime concern; this
//! module only owns the registry + the opt-in `/metrics` text exposition.

use std::collections::{BTreeMap, HashMap};

use serde::{Deserialize, Serialize};

/// The kind of a metric (`counter` / `gauge`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MetricType {
    Counter,
    Gauge,
}

impl MetricType {
    /// The wire/display string (`"counter"` / `"gauge"`).
    pub fn as_str(self) -> &'static str {
        match self {
            MetricType::Counter => "counter",
            MetricType::Gauge => "gauge",
        }
    }
}

/// A metric declaration: name, kind, HELP text and its label-name set.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MetricDefinition {
    pub name: String,
    #[serde(rename = "type")]
    pub kind: MetricType,
    pub help: String,
    #[serde(rename = "labelNames")]
    pub label_names: Vec<String>,
}

/// A label set: label name → value (all `label_names` of a metric should be present).
pub type LabelValues = BTreeMap<String, String>;

#[derive(Debug, Clone)]
struct Sample {
    labels: LabelValues,
    value: f64,
}

/// Escape a label value per the Prometheus text format (`\`, `"`, newline).
pub fn escape_label_value(v: &str) -> String {
    v.replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace('\n', "\\n")
}

/// Escape a HELP string per the Prometheus text format (`\`, newline).
pub fn escape_help(v: &str) -> String {
    v.replace('\\', "\\\\").replace('\n', "\\n")
}

/// Format a sample value: integers without a fractional part, otherwise the
/// shortest round-trip decimal. Mirrored byte-for-byte with the TS serializer.
pub fn format_metric_value(v: f64) -> String {
    if v.is_finite() && v.fract() == 0.0 {
        format!("{v:.0}")
    } else {
        format!("{v}")
    }
}

/// A minimal, deterministic metrics registry (counters + gauges with label sets)
/// and a Prometheus text-format serializer.
#[derive(Debug, Default)]
pub struct MetricsRegistry {
    order: Vec<String>,
    defs: HashMap<String, MetricDefinition>,
    series: HashMap<String, BTreeMap<String, Sample>>,
}

impl MetricsRegistry {
    /// An empty registry (no definitions).
    pub fn new() -> Self {
        Self::default()
    }

    /// Register a metric definition (idempotent by name; preserves first-seen order).
    pub fn define(&mut self, def: MetricDefinition) -> &mut Self {
        if !self.defs.contains_key(&def.name) {
            let name = def.name.clone();
            self.defs.insert(name.clone(), def);
            self.order.push(name.clone());
            self.series.insert(name, BTreeMap::new());
        }
        self
    }

    /// The registered definitions, in definition order.
    pub fn definitions(&self) -> Vec<&MetricDefinition> {
        self.order.iter().filter_map(|n| self.defs.get(n)).collect()
    }

    fn def(&self, name: &str) -> &MetricDefinition {
        self.defs
            .get(name)
            .unwrap_or_else(|| panic!("metric not defined: {name}"))
    }

    /// Canonical key for a label set (sorted `name=value`, NUL-joined).
    fn key_of(&self, def: &MetricDefinition, labels: &LabelValues) -> String {
        let mut names = def.label_names.clone();
        names.sort();
        names
            .iter()
            .map(|n| {
                let v = labels.get(n).map(String::as_str).unwrap_or("");
                format!("{n}\u{0}{v}")
            })
            .collect::<Vec<_>>()
            .join("\u{1}")
    }

    fn sample_mut(&mut self, name: &str, labels: &LabelValues) -> &mut Sample {
        let def = self.def(name).clone();
        let key = self.key_of(&def, labels);
        let map = self
            .series
            .get_mut(name)
            .unwrap_or_else(|| panic!("metric not defined: {name}"));
        map.entry(key).or_insert_with(|| Sample {
            labels: labels.clone(),
            value: 0.0,
        })
    }

    /// Increment a counter. Counters never decrease.
    pub fn inc(&mut self, name: &str, labels: LabelValues, amount: f64) {
        let def = self.def(name);
        assert!(
            def.kind == MetricType::Counter,
            "inc on non-counter metric: {name}"
        );
        assert!(amount >= 0.0, "counter {name} cannot be decremented");
        self.sample_mut(name, &labels).value += amount;
    }

    /// Set a gauge to an absolute value.
    pub fn set(&mut self, name: &str, labels: LabelValues, value: f64) {
        let def = self.def(name);
        assert!(
            def.kind == MetricType::Gauge,
            "set on non-gauge metric: {name}"
        );
        self.sample_mut(name, &labels).value = value;
    }

    /// Current value of a series (0 when never observed).
    pub fn get(&self, name: &str, labels: &LabelValues) -> f64 {
        let def = self.def(name);
        let key = self.key_of(def, labels);
        self.series
            .get(name)
            .and_then(|m| m.get(&key))
            .map(|s| s.value)
            .unwrap_or(0.0)
    }

    fn render_labels(&self, def: &MetricDefinition, labels: &LabelValues) -> String {
        if def.label_names.is_empty() {
            return String::new();
        }
        let mut names = def.label_names.clone();
        names.sort();
        let parts = names
            .iter()
            .map(|n| {
                let v = labels.get(n).map(String::as_str).unwrap_or("");
                format!("{n}=\"{}\"", escape_label_value(v))
            })
            .collect::<Vec<_>>();
        format!("{{{}}}", parts.join(","))
    }

    /// Serialize every defined metric to the Prometheus text exposition format.
    pub fn serialize(&self) -> String {
        let mut out: Vec<String> = Vec::new();
        for name in &self.order {
            let def = self.def(name);
            out.push(format!("# HELP {name} {}", escape_help(&def.help)));
            out.push(format!("# TYPE {name} {}", def.kind.as_str()));
            let map = self.series.get(name).expect("series present for def");
            let mut samples: Vec<(String, f64)> = map
                .values()
                .map(|s| (self.render_labels(def, &s.labels), s.value))
                .collect();
            samples.sort_by(|a, b| a.0.cmp(&b.0));
            for (lbl, value) in samples {
                out.push(format!("{name}{lbl} {}", format_metric_value(value)));
            }
        }
        out.join("\n") + "\n"
    }
}

/// The I.6 counter/gauge catalog (+ the I.11 control-room security counter). Every
/// bridge registers this set so `/metrics` always exposes the same HELP/TYPE
/// headers, and the TS↔Rust conformance fixtures pin the exact serialization.
pub fn bridge_metrics() -> Vec<MetricDefinition> {
    let c = |name: &str, help: &str, labels: &[&str]| MetricDefinition {
        name: name.to_string(),
        kind: MetricType::Counter,
        help: help.to_string(),
        label_names: labels.iter().map(|s| s.to_string()).collect(),
    };
    let g = |name: &str, help: &str, labels: &[&str]| MetricDefinition {
        name: name.to_string(),
        kind: MetricType::Gauge,
        help: help.to_string(),
        label_names: labels.iter().map(|s| s.to_string()).collect(),
    };
    vec![
        c(
            "matrix_china_messages_total",
            "Total messages bridged.",
            &["platform", "direction"],
        ),
        c(
            "matrix_china_media_failures_total",
            "Total media transfer failures.",
            &["platform", "code"],
        ),
        c(
            "matrix_china_thumbnail_failures_total",
            "Total thumbnail generation failures.",
            &["platform"],
        ),
        c(
            "matrix_china_disconnects_total",
            "Total adapter disconnects.",
            &["platform"],
        ),
        c(
            "matrix_china_dedup_dropped_total",
            "Total messages dropped by dedup.",
            &["platform"],
        ),
        c(
            "matrix_china_outbox_retries_total",
            "Total outbox send retries.",
            &["platform"],
        ),
        c(
            "matrix_china_control_room_unauthorized_total",
            "Total unauthorized control-room command attempts.",
            &["platform", "reason"],
        ),
        g(
            "matrix_china_connected",
            "Adapter connection state (1 connected, 0 not).",
            &["platform"],
        ),
        g(
            "matrix_china_outbox_depth",
            "Current outbox queue depth.",
            &["platform"],
        ),
        g(
            "matrix_china_inbound_queue_depth",
            "Current inbound queue depth.",
            &["platform"],
        ),
        g(
            "matrix_china_cursor_lag_seconds",
            "Adapter sync cursor lag in seconds.",
            &["platform"],
        ),
        g(
            "matrix_china_media_cache_bytes",
            "Media cache size in bytes.",
            &["platform"],
        ),
    ]
}

/// A registry pre-loaded with the full [`bridge_metrics`] catalog.
pub fn create_bridge_registry() -> MetricsRegistry {
    let mut reg = MetricsRegistry::new();
    for def in bridge_metrics() {
        reg.define(def);
    }
    reg
}

fn labels_with(platform: &str, extra: &[(&str, &str)]) -> LabelValues {
    let mut m = BTreeMap::new();
    m.insert("platform".to_string(), platform.to_string());
    for (k, v) in extra {
        m.insert((*k).to_string(), (*v).to_string());
    }
    m
}

/// A per-bridge, typed facade over a [`MetricsRegistry`]. It binds the `platform`
/// label once so the runtime/pipeline code never hard-codes metric names or label
/// sets (keeping the I.6 catalog in exactly one place).
#[derive(Debug)]
pub struct BridgeMetrics {
    reg: MetricsRegistry,
    platform: String,
}

impl BridgeMetrics {
    /// Wrap a registry, binding the `platform` label to `platform`.
    pub fn new(reg: MetricsRegistry, platform: &str) -> Self {
        Self {
            reg,
            platform: platform.to_string(),
        }
    }

    /// A facade over a fresh [`create_bridge_registry`].
    pub fn bridge(platform: &str) -> Self {
        Self::new(create_bridge_registry(), platform)
    }

    /// The underlying registry (for `/metrics` serialization + tests).
    pub fn registry(&self) -> &MetricsRegistry {
        &self.reg
    }

    fn labels(&self, extra: &[(&str, &str)]) -> LabelValues {
        labels_with(&self.platform, extra)
    }

    // -- I.6 counters ----------------------------------------------------------

    /// A remote -> Matrix message was bridged.
    pub fn message_in(&mut self) {
        self.reg.inc(
            "matrix_china_messages_total",
            self.labels(&[("direction", "in")]),
            1.0,
        );
    }
    /// A Matrix -> remote message was bridged.
    pub fn message_out(&mut self) {
        self.reg.inc(
            "matrix_china_messages_total",
            self.labels(&[("direction", "out")]),
            1.0,
        );
    }
    /// A media transfer failed with the given MEDIA-* code.
    pub fn media_failure(&mut self, code: &str) {
        self.reg.inc(
            "matrix_china_media_failures_total",
            self.labels(&[("code", code)]),
            1.0,
        );
    }
    /// A thumbnail generation failed.
    pub fn thumbnail_failure(&mut self) {
        self.reg.inc(
            "matrix_china_thumbnail_failures_total",
            self.labels(&[]),
            1.0,
        );
    }
    /// The adapter disconnected.
    pub fn disconnect(&mut self) {
        self.reg
            .inc("matrix_china_disconnects_total", self.labels(&[]), 1.0);
    }
    /// An inbound message was dropped by dedup.
    pub fn dedup_dropped(&mut self) {
        self.reg
            .inc("matrix_china_dedup_dropped_total", self.labels(&[]), 1.0);
    }
    /// An outbox row was re-scheduled for retry.
    pub fn outbox_retry(&mut self) {
        self.reg
            .inc("matrix_china_outbox_retries_total", self.labels(&[]), 1.0);
    }
    /// An unauthorized control-room command was rejected (I.11 alert metric).
    pub fn control_room_unauthorized(&mut self, reason: &str) {
        self.reg.inc(
            "matrix_china_control_room_unauthorized_total",
            self.labels(&[("reason", reason)]),
            1.0,
        );
    }

    // -- I.6 gauges ------------------------------------------------------------

    /// Adapter connection state (1 connected, 0 not).
    pub fn set_connected(&mut self, connected: bool) {
        let v = if connected { 1.0 } else { 0.0 };
        self.reg.set("matrix_china_connected", self.labels(&[]), v);
    }
    /// Current outbox queue depth.
    pub fn set_outbox_depth(&mut self, depth: f64) {
        self.reg
            .set("matrix_china_outbox_depth", self.labels(&[]), depth);
    }
    /// Current inbound queue depth.
    pub fn set_inbound_queue_depth(&mut self, depth: f64) {
        self.reg
            .set("matrix_china_inbound_queue_depth", self.labels(&[]), depth);
    }
    /// Adapter sync cursor lag in seconds.
    pub fn set_cursor_lag(&mut self, seconds: f64) {
        self.reg
            .set("matrix_china_cursor_lag_seconds", self.labels(&[]), seconds);
    }
    /// Media cache size in bytes.
    pub fn set_media_cache_bytes(&mut self, bytes: f64) {
        self.reg
            .set("matrix_china_media_cache_bytes", self.labels(&[]), bytes);
    }

    /// Serialize the whole registry to the Prometheus text exposition format.
    pub fn serialize(&self) -> String {
        self.reg.serialize()
    }

    /// I.6 Tier-1: a compact `k=v` line of the key counters/gauges for periodic
    /// structured logging (always-on, no Prometheus scrape required). Metrics with a
    /// free-form label (`media_failures{code}`, `control_room_unauthorized{reason}`)
    /// are omitted here — they are exposed in full via `/metrics`.
    pub fn tier1_line(&self) -> String {
        let p = self.labels(&[]);
        let pin = self.labels(&[("direction", "in")]);
        let pout = self.labels(&[("direction", "out")]);
        [
            format!("platform={}", self.platform),
            format!(
                "messages_in={}",
                format_metric_value(self.reg.get("matrix_china_messages_total", &pin))
            ),
            format!(
                "messages_out={}",
                format_metric_value(self.reg.get("matrix_china_messages_total", &pout))
            ),
            format!(
                "disconnects={}",
                format_metric_value(self.reg.get("matrix_china_disconnects_total", &p))
            ),
            format!(
                "dedup_dropped={}",
                format_metric_value(self.reg.get("matrix_china_dedup_dropped_total", &p))
            ),
            format!(
                "outbox_retries={}",
                format_metric_value(self.reg.get("matrix_china_outbox_retries_total", &p))
            ),
            format!(
                "connected={}",
                format_metric_value(self.reg.get("matrix_china_connected", &p))
            ),
        ]
        .join(" ")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn define_is_idempotent_and_preserves_order() {
        let mut reg = MetricsRegistry::new();
        let d = MetricDefinition {
            name: "m".to_string(),
            kind: MetricType::Counter,
            help: "h".to_string(),
            label_names: vec!["platform".to_string()],
        };
        reg.define(d.clone());
        reg.define(d.clone());
        assert_eq!(reg.definitions().len(), 1);
    }

    #[test]
    fn counters_accumulate_and_gauges_set() {
        let mut reg = create_bridge_registry();
        let mut l = BTreeMap::new();
        l.insert("platform".to_string(), "wecom".to_string());
        l.insert("direction".to_string(), "in".to_string());
        reg.inc("matrix_china_messages_total", l.clone(), 2.0);
        reg.inc("matrix_china_messages_total", l.clone(), 1.0);
        assert_eq!(reg.get("matrix_china_messages_total", &l), 3.0);
        let mut g = BTreeMap::new();
        g.insert("platform".to_string(), "wecom".to_string());
        reg.set("matrix_china_connected", g.clone(), 1.0);
        assert_eq!(reg.get("matrix_china_connected", &g), 1.0);
    }

    #[test]
    #[should_panic(expected = "inc on non-counter metric")]
    fn inc_on_gauge_panics() {
        let mut reg = create_bridge_registry();
        reg.inc("matrix_china_connected", BTreeMap::new(), 1.0);
    }

    #[test]
    fn format_metric_value_matches_rules() {
        assert_eq!(format_metric_value(3.0), "3");
        assert_eq!(format_metric_value(1.5), "1.5");
        assert_eq!(format_metric_value(0.0), "0");
    }

    #[test]
    fn facade_binds_platform_and_tier1_line() {
        let mut m = BridgeMetrics::bridge("wecom");
        m.message_in();
        m.message_out();
        m.set_connected(true);
        assert_eq!(
            m.tier1_line(),
            "platform=wecom messages_in=1 messages_out=1 disconnects=0 dedup_dropped=0 outbox_retries=0 connected=1"
        );
        assert!(m
            .serialize()
            .contains("matrix_china_connected{platform=\"wecom\"} 1"));
    }

    #[test]
    fn catalog_has_twelve_definitions() {
        assert_eq!(bridge_metrics().len(), 12);
        assert_eq!(create_bridge_registry().definitions().len(), 12);
    }
}
