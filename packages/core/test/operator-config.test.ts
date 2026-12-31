import { describe, it, expect } from "vitest";
import {
  loadOperatorConfigFromEnv,
  OPERATOR_ENV,
  DEFAULT_HEALTH_STALL_THRESHOLD_MS,
} from "../src/operator-config.js";
import { DEFAULT_CONTROL_ROOM_AUTHZ } from "../src/control-room.js";

describe("loadOperatorConfigFromEnv (I.1 / I.6 / I.11, M6)", () => {
  it("fail-closed defaults on an empty env (no rooms, no admins, prometheus ON)", () => {
    const cfg = loadOperatorConfigFromEnv({});
    expect(cfg.authz).toEqual(DEFAULT_CONTROL_ROOM_AUTHZ);
    expect(cfg.authz.controlRoomIds).toEqual([]);
    expect(cfg.authz.admins).toEqual([]);
    expect(cfg.metricsPrometheusEnabled).toBe(true);
    expect(cfg.healthStallThresholdMs).toBe(DEFAULT_HEALTH_STALL_THRESHOLD_MS);
  });

  it("parses comma-separated room ids + admins, trimming blanks", () => {
    const cfg = loadOperatorConfigFromEnv({
      [OPERATOR_ENV.controlRoomIds]: "!a:localhost, ,!b:localhost",
      [OPERATOR_ENV.controlRoomAdmins]: "@op:localhost,,@op2:localhost",
    });
    expect(cfg.authz.controlRoomIds).toEqual(["!a:localhost", "!b:localhost"]);
    expect(cfg.authz.admins).toEqual(["@op:localhost", "@op2:localhost"]);
  });

  it("parses the power-level minimums, falling back on invalid input", () => {
    const cfg = loadOperatorConfigFromEnv({
      [OPERATOR_ENV.controlRoomMinPlWrite]: "75",
      [OPERATOR_ENV.controlRoomMinPlDestructive]: "not-a-number",
    });
    expect(cfg.authz.minPlWrite).toBe(75);
    expect(cfg.authz.minPlDestructive).toBe(DEFAULT_CONTROL_ROOM_AUTHZ.minPlDestructive);
  });

  it("honours an explicit METRICS_PROMETHEUS_ENABLED=false (Tier-2 off)", () => {
    expect(
      loadOperatorConfigFromEnv({ [OPERATOR_ENV.metricsPrometheusEnabled]: "false" })
        .metricsPrometheusEnabled,
    ).toBe(false);
    expect(
      loadOperatorConfigFromEnv({ [OPERATOR_ENV.metricsPrometheusEnabled]: "off" })
        .metricsPrometheusEnabled,
    ).toBe(false);
    expect(
      loadOperatorConfigFromEnv({ [OPERATOR_ENV.metricsPrometheusEnabled]: "1" })
        .metricsPrometheusEnabled,
    ).toBe(true);
  });

  it("parses HEALTH_STALL_THRESHOLD_MS", () => {
    expect(
      loadOperatorConfigFromEnv({ [OPERATOR_ENV.healthStallThresholdMs]: "5000" })
        .healthStallThresholdMs,
    ).toBe(5000);
  });
});
