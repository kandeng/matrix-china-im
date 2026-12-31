import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import {
  MetricsRegistry,
  createBridgeRegistry,
  BRIDGE_METRICS,
  formatMetricValue,
  escapeLabelValue,
  type MetricDefinition,
  type LabelValues,
} from "../src/metrics.js";

const FIX = "test/fixtures/metrics";

interface FixtureOp {
  op: "inc" | "set";
  name: string;
  labels?: LabelValues;
  amount?: number;
  value?: number;
}
interface FixtureCase {
  name: string;
  input: { definitions: MetricDefinition[]; ops: FixtureOp[] };
  expected: string;
}

function loadCases(): FixtureCase[] {
  if (!existsSync(FIX)) return [];
  return readdirSync(FIX)
    .filter((f) => f.endsWith(".json"))
    .flatMap((f) => JSON.parse(readFileSync(join(FIX, f), "utf8")).cases as FixtureCase[]);
}

function build(input: { definitions: MetricDefinition[]; ops: FixtureOp[] }): string {
  const reg = new MetricsRegistry();
  for (const def of input.definitions) reg.define(def);
  for (const op of input.ops) {
    if (op.op === "inc") reg.inc(op.name, op.labels ?? {}, op.amount ?? 1);
    else reg.set(op.name, op.labels ?? {}, op.value ?? 0);
  }
  return reg.serialize();
}

describe("metrics serializer conformance (I.6, shared with Rust)", () => {
  for (const c of loadCases()) {
    it(c.name, () => {
      expect(build(c.input)).toBe(c.expected);
    });
  }
});

describe("MetricsRegistry", () => {
  it("accumulates counters and reflects the latest gauge value", () => {
    const reg = new MetricsRegistry()
      .define({ name: "c_total", type: "counter", help: "C.", labelNames: ["k"] })
      .define({ name: "g", type: "gauge", help: "G.", labelNames: ["k"] });
    reg.inc("c_total", { k: "a" });
    reg.inc("c_total", { k: "a" }, 4);
    reg.set("g", { k: "a" }, 7);
    reg.set("g", { k: "a" }, 3);
    expect(reg.get("c_total", { k: "a" })).toBe(5);
    expect(reg.get("g", { k: "a" })).toBe(3);
    expect(reg.get("c_total", { k: "missing" })).toBe(0);
  });

  it("refuses to inc a gauge, set a counter, decrement, or touch an undefined metric", () => {
    const reg = new MetricsRegistry()
      .define({ name: "c_total", type: "counter", help: "C.", labelNames: [] })
      .define({ name: "g", type: "gauge", help: "G.", labelNames: [] });
    expect(() => reg.inc("g")).toThrow(/non-counter/);
    expect(() => reg.set("c_total", {}, 1)).toThrow(/non-gauge/);
    expect(() => reg.inc("c_total", {}, -1)).toThrow(/decremented/);
    expect(() => reg.inc("nope")).toThrow(/not defined/);
  });

  it("is idempotent on define and preserves first-seen order", () => {
    const reg = new MetricsRegistry()
      .define({ name: "a", type: "counter", help: "A.", labelNames: [] })
      .define({ name: "b", type: "counter", help: "B.", labelNames: [] })
      .define({ name: "a", type: "counter", help: "A again.", labelNames: [] });
    expect(reg.definitions().map((d) => d.name)).toEqual(["a", "b"]);
    expect(reg.definitions()[0].help).toBe("A.");
  });

  it("emits HELP/TYPE for a defined-but-unobserved metric", () => {
    const reg = new MetricsRegistry().define({ name: "lonely_total", type: "counter", help: "L.", labelNames: ["k"] });
    expect(reg.serialize()).toBe("# HELP lonely_total L.\n# TYPE lonely_total counter\n");
  });
});

describe("formatMetricValue / escapeLabelValue", () => {
  it("formats integers without a fractional part", () => {
    expect(formatMetricValue(0)).toBe("0");
    expect(formatMetricValue(42)).toBe("42");
    expect(formatMetricValue(1.5)).toBe("1.5");
  });
  it("escapes backslash, quote, and newline in label values", () => {
    expect(escapeLabelValue('a"b\\c\nd')).toBe('a\\"b\\\\c\\nd');
  });
});

describe("createBridgeRegistry (I.6 catalog)", () => {
  it("registers every catalog metric in order", () => {
    const reg = createBridgeRegistry();
    expect(reg.definitions().map((d) => d.name)).toEqual(BRIDGE_METRICS.map((d) => d.name));
  });

  it("exposes the I.6 counter/gauge names in the serialized text", () => {
    const reg = createBridgeRegistry();
    reg.inc("matrix_china_messages_total", { platform: "wecom", direction: "in" });
    reg.set("matrix_china_connected", { platform: "wecom" }, 1);
    const text = reg.serialize();
    for (const name of [
      "matrix_china_messages_total",
      "matrix_china_media_failures_total",
      "matrix_china_thumbnail_failures_total",
      "matrix_china_disconnects_total",
      "matrix_china_dedup_dropped_total",
      "matrix_china_outbox_retries_total",
      "matrix_china_connected",
      "matrix_china_outbox_depth",
      "matrix_china_inbound_queue_depth",
      "matrix_china_cursor_lag_seconds",
      "matrix_china_media_cache_bytes",
      "matrix_china_control_room_unauthorized_total",
    ]) {
      expect(text).toContain(`# TYPE ${name} `);
    }
    expect(text).toContain('matrix_china_messages_total{direction="in",platform="wecom"} 1');
    expect(text).toContain('matrix_china_connected{platform="wecom"} 1');
  });
});
