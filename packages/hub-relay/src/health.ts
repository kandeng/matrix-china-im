/**
 * `/health` + `/metrics` HTTP surface (design02 Part W).
 *
 * The relay reports **its own** liveness (is `/sync` advancing?) and the outbound
 * queue depth. It deliberately does NOT claim to know whether a bridge or an IM
 * account is up: bridge health ≠ IM connectivity (Part W). Per-platform silence is
 * surfaced as `lastEventAt` only — never as a hard down-state — because a quiet IM
 * group is legitimate. Status folding reuses core's {@link computeHealth} so the
 * relay's report is shape-compatible with the bridges'.
 */
import { createServer, type Server } from "node:http";
import type { Platform } from "@matrix-china-im/core";
import { computeHealth, type AdapterHealthInput, type HealthReport } from "@matrix-china-im/core";
import type { Logger } from "./logger.js";
import type { RelayMetrics } from "./relay.js";

export interface RelayHealthInput {
  nowMs: number;
  /** True while `/sync` is advancing (the relay's own homeserver reachability). */
  syncConnected: boolean;
  /** ms without a successful `/sync` before the relay itself is considered stalled. */
  stallThresholdMs: number;
  /** Per-platform last portal event (observational; Part W). */
  liveness: Array<{ platform: Platform; lastEventAt: number | null }>;
  metrics: RelayMetrics;
  /** Whether the gated M2 outbound path is enabled. */
  outboundEnabled: boolean;
}

/** Fold relay liveness into the shared {@link HealthReport} shape. */
export function buildRelayHealth(input: RelayHealthInput): HealthReport {
  const adapters: Partial<Record<Platform, AdapterHealthInput>> = {};
  for (const l of input.liveness) {
    adapters[l.platform] = {
      // The relay only asserts its OWN sync connectivity; a portal with no recent
      // traffic is not "disconnected" (Part W). probeFailing stays false so silence
      // never folds into a stall.
      connected: input.syncConnected,
      accounts: 1,
      ...(l.lastEventAt !== null ? { lastEventAt: l.lastEventAt } : {}),
      outboxDepth: input.metrics.outboundSent,
    };
  }
  return computeHealth({
    synapse: input.syncConnected,
    nowMs: input.nowMs,
    stallThresholdMs: input.stallThresholdMs,
    adapters,
  });
}

export interface HealthServer {
  port: number;
  close(): Promise<void>;
}

/** Start the `/health` + `/metrics` server. Binds loopback by default. */
export function startHealthServer(opts: {
  port: number;
  host?: string;
  getHealth: () => RelayHealthInput;
  logger: Logger;
}): Promise<HealthServer> {
  const host = opts.host ?? "127.0.0.1";
  return new Promise((resolve, reject) => {
    let server: Server;
    try {
      server = createServer((req, res) => {
        const url = req.url ?? "/";
        try {
          const input = opts.getHealth();
          if (url.startsWith("/metrics")) {
            const body = JSON.stringify({
              outbound_enabled: input.outboundEnabled,
              ...input.metrics,
            });
            res.writeHead(200, { "content-type": "application/json" });
            res.end(body);
            return;
          }
          // Default: /health
          const report = buildRelayHealth(input);
          res.writeHead(report.httpStatus, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              component: "hub-relay",
              outbound_enabled: input.outboundEnabled,
              ...report,
            }),
          );
        } catch (err) {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ status: "error", error: String(err) }));
        }
      });
    } catch (err) {
      reject(err);
      return;
    }
    server.once("error", reject);
    server.listen(opts.port, host, () => {
      server.removeListener("error", reject);
      const addr = server.address();
      const boundPort = typeof addr === "object" && addr !== null ? addr.port : opts.port;
      opts.logger.info(`health server listening on http://${host}:${boundPort}/health`);
      resolve({
        port: boundPort,
        close: () =>
          new Promise<void>((r) => {
            server.close(() => r());
          }),
      });
    });
  });
}
