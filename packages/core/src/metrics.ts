/**
 * Tier-2 metrics registry + Prometheus text serializer (DESIGN.md Part I.6).
 *
 * Dependency-free by design: the pure core stays dep-light and the SAME byte-level
 * text format is mirrored in Rust (`crates/wechat-bridge/src/core/metrics.rs`) and
 * held to it by shared conformance fixtures. Determinism rules (both languages MUST
 * agree):
 *   - metrics are emitted in DEFINITION order;
 *   - within a metric, samples are sorted by their rendered label string;
 *   - label names inside a sample are sorted alphabetically;
 *   - integer values render without a fractional part, non-integers via the
 *     shortest round-trip decimal (fixtures stick to values both langs agree on).
 *
 * Tier-1 (always-on structured-log counters/gauges) is a runtime concern; this
 * module only owns the registry + the opt-in `/metrics` text exposition.
 */

export type MetricType = "counter" | "gauge";

export interface MetricDefinition {
  readonly name: string;
  readonly type: MetricType;
  readonly help: string;
  readonly labelNames: readonly string[];
}

/** A label set: label name → value (all `labelNames` of a metric should be present). */
export type LabelValues = Record<string, string>;

interface Sample {
  readonly labels: LabelValues;
  value: number;
}

/** Escape a label value per the Prometheus text format (`\`, `"`, newline). */
export function escapeLabelValue(v: string): string {
  return v.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
}

/** Escape a HELP string per the Prometheus text format (`\`, newline). */
export function escapeHelp(v: string): string {
  return v.replace(/\\/g, "\\\\").replace(/\n/g, "\\n");
}

/**
 * Format a sample value: integers without a fractional part, otherwise the
 * shortest round-trip decimal. Mirrored byte-for-byte by the Rust serializer.
 */
export function formatMetricValue(v: number): string {
  return Number.isInteger(v) ? v.toFixed(0) : String(v);
}

/**
 * A minimal, deterministic metrics registry (counters + gauges with label sets)
 * and a Prometheus text-format serializer.
 */
export class MetricsRegistry {
  private readonly defs = new Map<string, MetricDefinition>();
  private readonly order: string[] = [];
  private readonly series = new Map<string, Map<string, Sample>>();

  /** Register a metric definition (idempotent by name; preserves first-seen order). */
  define(def: MetricDefinition): this {
    if (!this.defs.has(def.name)) {
      this.defs.set(def.name, def);
      this.order.push(def.name);
      this.series.set(def.name, new Map());
    }
    return this;
  }

  /** The registered definitions, in definition order. */
  definitions(): MetricDefinition[] {
    return this.order.map((n) => this.defs.get(n)!);
  }

  private def(name: string): MetricDefinition {
    const d = this.defs.get(name);
    if (!d) throw new Error(`metric not defined: ${name}`);
    return d;
  }

  /** Canonical key for a label set (sorted `name=value`, NUL-joined). */
  private keyOf(def: MetricDefinition, labels: LabelValues): string {
    return def.labelNames
      .slice()
      .sort()
      .map((n) => `${n}\u0000${labels[n] ?? ""}`)
      .join("\u0001");
  }

  private sample(name: string, labels: LabelValues): Sample {
    const def = this.def(name);
    const map = this.series.get(name)!;
    const k = this.keyOf(def, labels);
    let s = map.get(k);
    if (!s) {
      s = { labels: { ...labels }, value: 0 };
      map.set(k, s);
    }
    return s;
  }

  /** Increment a counter (default +1). Counters never decrease. */
  inc(name: string, labels: LabelValues = {}, amount = 1): void {
    const def = this.def(name);
    if (def.type !== "counter") throw new Error(`inc on non-counter metric: ${name}`);
    if (amount < 0) throw new Error(`counter ${name} cannot be decremented`);
    this.sample(name, labels).value += amount;
  }

  /** Set a gauge to an absolute value. */
  set(name: string, labels: LabelValues, value: number): void {
    const def = this.def(name);
    if (def.type !== "gauge") throw new Error(`set on non-gauge metric: ${name}`);
    this.sample(name, labels).value = value;
  }

  /** Current value of a series (0 when never observed). */
  get(name: string, labels: LabelValues = {}): number {
    const def = this.def(name);
    const map = this.series.get(name)!;
    return map.get(this.keyOf(def, labels))?.value ?? 0;
  }

  private renderLabels(def: MetricDefinition, labels: LabelValues): string {
    if (def.labelNames.length === 0) return "";
    const parts = def.labelNames
      .slice()
      .sort()
      .map((n) => `${n}="${escapeLabelValue(labels[n] ?? "")}"`);
    return `{${parts.join(",")}}`;
  }

  /** Serialize every defined metric to the Prometheus text exposition format. */
  serialize(): string {
    const out: string[] = [];
    for (const name of this.order) {
      const def = this.defs.get(name)!;
      out.push(`# HELP ${name} ${escapeHelp(def.help)}`);
      out.push(`# TYPE ${name} ${def.type}`);
      const map = this.series.get(name)!;
      const samples = [...map.values()].map((s) => ({ s, lbl: this.renderLabels(def, s.labels) }));
      samples.sort((a, b) => (a.lbl < b.lbl ? -1 : a.lbl > b.lbl ? 1 : 0));
      for (const { s, lbl } of samples) {
        out.push(`${name}${lbl} ${formatMetricValue(s.value)}`);
      }
    }
    return out.join("\n") + "\n";
  }
}

/**
 * The I.6 counter/gauge catalog (+ the I.11 control-room security counter). Every
 * bridge registers this set so `/metrics` always exposes the same HELP/TYPE
 * headers, and the TS↔Rust conformance fixtures pin the exact serialization.
 */
export const BRIDGE_METRICS: readonly MetricDefinition[] = [
  { name: "matrix_china_messages_total", type: "counter", help: "Total messages bridged.", labelNames: ["platform", "direction"] },
  { name: "matrix_china_media_failures_total", type: "counter", help: "Total media transfer failures.", labelNames: ["platform", "code"] },
  { name: "matrix_china_thumbnail_failures_total", type: "counter", help: "Total thumbnail generation failures.", labelNames: ["platform"] },
  { name: "matrix_china_disconnects_total", type: "counter", help: "Total adapter disconnects.", labelNames: ["platform"] },
  { name: "matrix_china_dedup_dropped_total", type: "counter", help: "Total messages dropped by dedup.", labelNames: ["platform"] },
  { name: "matrix_china_outbox_retries_total", type: "counter", help: "Total outbox send retries.", labelNames: ["platform"] },
  { name: "matrix_china_control_room_unauthorized_total", type: "counter", help: "Total unauthorized control-room command attempts.", labelNames: ["platform", "reason"] },
  { name: "matrix_china_connected", type: "gauge", help: "Adapter connection state (1 connected, 0 not).", labelNames: ["platform"] },
  { name: "matrix_china_outbox_depth", type: "gauge", help: "Current outbox queue depth.", labelNames: ["platform"] },
  { name: "matrix_china_inbound_queue_depth", type: "gauge", help: "Current inbound queue depth.", labelNames: ["platform"] },
  { name: "matrix_china_cursor_lag_seconds", type: "gauge", help: "Adapter sync cursor lag in seconds.", labelNames: ["platform"] },
  { name: "matrix_china_media_cache_bytes", type: "gauge", help: "Media cache size in bytes.", labelNames: ["platform"] },
];

/** A registry pre-loaded with the full {@link BRIDGE_METRICS} catalog. */
export function createBridgeRegistry(): MetricsRegistry {
  const reg = new MetricsRegistry();
  for (const def of BRIDGE_METRICS) reg.define(def);
  return reg;
}

/**
 * A per-bridge, typed facade over a {@link MetricsRegistry}. It binds the
 * `platform` label once so the runtime/pipeline code never hard-codes metric
 * names or label sets (keeping the I.6 catalog in exactly one place). Every
 * method is a no-op-safe increment/gauge-set; the underlying registry still
 * enforces counter/gauge typing.
 */
export class BridgeMetrics {
  constructor(
    private readonly reg: MetricsRegistry,
    private readonly platform: string,
  ) {}

  /** The underlying registry (for `/metrics` serialization + tests). */
  registry(): MetricsRegistry {
    return this.reg;
  }

  private labels(extra: LabelValues = {}): LabelValues {
    return { platform: this.platform, ...extra };
  }

  // -- I.6 counters ----------------------------------------------------------

  /** A remote -> Matrix message was bridged. */
  messageIn(): void {
    this.reg.inc("matrix_china_messages_total", this.labels({ direction: "in" }));
  }
  /** A Matrix -> remote message was bridged. */
  messageOut(): void {
    this.reg.inc("matrix_china_messages_total", this.labels({ direction: "out" }));
  }
  /** A media transfer failed with the given MEDIA-* code. */
  mediaFailure(code: string): void {
    this.reg.inc("matrix_china_media_failures_total", this.labels({ code }));
  }
  /** A thumbnail generation failed. */
  thumbnailFailure(): void {
    this.reg.inc("matrix_china_thumbnail_failures_total", this.labels());
  }
  /** The adapter disconnected. */
  disconnect(): void {
    this.reg.inc("matrix_china_disconnects_total", this.labels());
  }
  /** An inbound message was dropped by dedup. */
  dedupDropped(): void {
    this.reg.inc("matrix_china_dedup_dropped_total", this.labels());
  }
  /** An outbox row was re-scheduled for retry. */
  outboxRetry(): void {
    this.reg.inc("matrix_china_outbox_retries_total", this.labels());
  }
  /** An unauthorized control-room command was rejected (I.11 alert metric). */
  controlRoomUnauthorized(reason: string): void {
    this.reg.inc("matrix_china_control_room_unauthorized_total", this.labels({ reason }));
  }

  // -- I.6 gauges ------------------------------------------------------------

  /** Adapter connection state (1 connected, 0 not). */
  setConnected(connected: boolean): void {
    this.reg.set("matrix_china_connected", this.labels(), connected ? 1 : 0);
  }
  /** Current outbox queue depth. */
  setOutboxDepth(depth: number): void {
    this.reg.set("matrix_china_outbox_depth", this.labels(), depth);
  }
  /** Current inbound queue depth. */
  setInboundQueueDepth(depth: number): void {
    this.reg.set("matrix_china_inbound_queue_depth", this.labels(), depth);
  }
  /** Adapter sync cursor lag in seconds. */
  setCursorLag(seconds: number): void {
    this.reg.set("matrix_china_cursor_lag_seconds", this.labels(), seconds);
  }
  /** Media cache size in bytes. */
  setMediaCacheBytes(bytes: number): void {
    this.reg.set("matrix_china_media_cache_bytes", this.labels(), bytes);
  }

  /** Serialize the whole registry to the Prometheus text exposition format. */
  serialize(): string {
    return this.reg.serialize();
  }

  /**
   * I.6 Tier-1: a compact `k=v` line of the key counters/gauges for periodic
   * structured logging (always-on, no Prometheus scrape required). Metrics with a
   * free-form label (`media_failures{code}`, `control_room_unauthorized{reason}`)
   * are omitted here — they are exposed in full via `/metrics`.
   */
  tier1Line(): string {
    const p: LabelValues = { platform: this.platform };
    return [
      `platform=${this.platform}`,
      `messages_in=${this.reg.get("matrix_china_messages_total", { ...p, direction: "in" })}`,
      `messages_out=${this.reg.get("matrix_china_messages_total", { ...p, direction: "out" })}`,
      `disconnects=${this.reg.get("matrix_china_disconnects_total", p)}`,
      `dedup_dropped=${this.reg.get("matrix_china_dedup_dropped_total", p)}`,
      `outbox_retries=${this.reg.get("matrix_china_outbox_retries_total", p)}`,
      `connected=${this.reg.get("matrix_china_connected", p)}`,
    ].join(" ");
  }
}
