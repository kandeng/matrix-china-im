#!/usr/bin/env node
/**
 * Hub Relay entrypoint (design02 Part Z gated sequencing).
 *
 * Boot order:
 *   1. load + **validate** config; any fatal error refuses to start (exit 2);
 *   2. acquire the single-instance PID lock (degrade-safe);
 *   3. open the durable SQLite store;
 *   4. **fail-closed** hub adoption (Part T) — identity/membership/portal-hint
 *      checks must all pass or the relay refuses to start (exit 3);
 *   5. start `/health`, then run the bounded-initial-sync `/sync` loop.
 *
 * The hub→portal send path (M2) stays GATED behind `outbound_enabled` (default
 * false): the relay merges portal→hub only until the Part P spike passes.
 */
import { readFileSync } from "node:fs";
import { acquirePidFile, type PidFileHandle } from "@matrix-china-im/core";
import { loadConfig, type RelayConfig } from "./config.js";
import { createLogger, type Logger } from "./logger.js";
import { HttpMatrixClient } from "./matrix-client.js";
import { HubRelay } from "./relay.js";
import { SyncLoop } from "./sync.js";
import { startHealthServer, type HealthServer } from "./health.js";
import { SqliteRelayStore } from "./store/sqlite-store.js";

const STALL_THRESHOLD_MS = 3 * 60_000; // 3 min without a sync advance => stalled.

function readConfigFile(path: string | undefined, logger: Logger): unknown {
  if (path === undefined || path === "") return {};
  try {
    return JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch (err) {
    logger.error(`failed to read config file ${path}: ${String(err)}`);
    process.exit(2);
  }
}

async function main(): Promise<void> {
  const logger = createLogger("hub-relay");
  const configPath = process.env.HUB_RELAY_CONFIG ?? process.argv[2];
  const raw = readConfigFile(configPath, logger);
  const result = loadConfig(raw, process.env as Record<string, string | undefined>);
  if (!result.ok) {
    for (const e of result.errors) logger.error(`config: ${e}`);
    logger.error("refusing to start: config validation failed (design02 Part H/T)");
    process.exit(2);
  }
  const config: RelayConfig = result.config;

  if (!config.outboundEnabled) {
    logger.warn(
      "M2 outbound is GATED (outbound_enabled=false): portal->hub merge only; " +
        "hub replies will NOT be sent to portals (design02 Part Z)",
    );
  }
  if (config.mediaEnabled) {
    // validateConfig already refuses this; belt-and-braces.
    logger.error("media is disabled in the MVP (Part F); refusing to start");
    process.exit(2);
  }

  const pid: PidFileHandle | null = acquirePidFile(
    process.env as Record<string, string | undefined>,
    config.instanceLock,
    process.pid,
    (m) => logger.warn(m),
  );

  const store = new SqliteRelayStore(config.dbPath);
  const client = new HttpMatrixClient(config.homeserverUrl, config.accessToken);
  const relay = new HubRelay({ config, store, client, logger });

  try {
    await relay.adopt();
  } catch (err) {
    logger.error(`hub adoption failed (fail-closed, Part T): ${String(err)}`);
    store.close();
    pid?.release();
    process.exit(3);
  }

  let health: HealthServer | null = null;
  try {
    health = await startHealthServer({
      port: config.healthPort,
      logger,
      getHealth: () => {
        const nowMs = Date.now();
        const since = store.getSyncState()?.sinceTs ?? null;
        const syncConnected = since !== null && nowMs - since < STALL_THRESHOLD_MS;
        return {
          nowMs,
          syncConnected,
          stallThresholdMs: STALL_THRESHOLD_MS,
          liveness: relay.portalLiveness(),
          metrics: relay.getMetrics(),
          outboundEnabled: config.outboundEnabled,
        };
      },
    });
  } catch (err) {
    logger.error(`failed to start health server: ${String(err)}`);
    store.close();
    pid?.release();
    process.exit(4);
  }

  const sync = new SyncLoop(
    { client, store, logger },
    {
      syncTimeoutMs: config.syncTimeoutMs,
      initialTimelineLimit: config.initialSyncTimelineLimit,
      idleDelayMs: 250,
    },
  );

  // Periodic maintenance: prune the seen-events dedup table; drain the separate
  // outbound retry queue only when M2 is enabled (Part I).
  const maintenance = setInterval(() => {
    try {
      store.pruneSeen(Date.now(), config.seenEventsTtlMs);
    } catch (err) {
      logger.error(`pruneSeen failed: ${String(err)}`);
    }
    if (config.outboundEnabled) {
      relay.drainOutbound().catch((err) => logger.error(`drainOutbound failed: ${String(err)}`));
    }
  }, 5_000);

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info(`received ${signal}; shutting down`);
    sync.stop();
    clearInterval(maintenance);
    void (async () => {
      try {
        await health?.close();
      } catch {
        /* best effort */
      }
      try {
        store.close();
      } catch {
        /* best effort */
      }
      pid?.release();
      process.exit(0);
    })();
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));

  logger.info(
    `hub-relay starting: hub=${config.hubRoomIds[0]} portals=${config.portals.length} mode=${config.mode}`,
  );
  await sync.run((roomId, event) => relay.handleEvent(roomId, event));
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error(`hub-relay fatal: ${String(err)}`);
  process.exit(1);
});
