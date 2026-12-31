#!/usr/bin/env node
/**
 * WeCom bridge boot (DESIGN.md Part L / M5 Batch C).
 *
 * Two modes:
 *   --generate-registration   Offline: mint + print the `registration.yaml`
 *                             (core `registration.ts`) for this appservice.
 *   serve (default)           Live: load the registration + config, build the
 *                             platform adapter, the live bot-sdk-backed
 *                             {@link AppserviceMatrixClient}, and a
 *                             {@link BridgeRuntime}, then serve the appservice
 *                             transaction endpoint and pump the outbound FIFO.
 *
 * The pure pieces ({@link buildRegistrationYaml}, {@link parseArgs},
 * {@link createWecomRuntime}) are exported and unit-tested offline with fakes; only
 * {@link main} touches the process/network.
 */
import {
  acquirePidFile,
  asBotMxid,
  controlRoomAliasLocalpart,
  createAppserviceIntentFactory,
  createBridgeRegistry,
  createBridgeRuntime,
  loadOperatorConfigFromEnv,
  loadMembershipConfigFromEnv,
  AppserviceMatrixClient,
  BridgeRuntime,
  DEFAULT_PORTAL_CONFIG,
  generateRegistration,
  loadRegistration,
  serializeRegistration,
  SqliteMappingStore,
  type ControlRoomRuntimeConfig,
  type MatrixClient,
  type MappingStore,
  type MetricsRegistry,
  type NoticeEvent,
  type Platform,
  type PortalConfig,
  type ReinviteConfig,
  type RemoteAdapter,
  type RegistrationFields,
} from "@matrix-china-im/core";
import { createWecomAdapter } from "./adapter.js";
import { loadWecomConfigFromEnv } from "./config.js";
import { ADAPTER } from "./index.js";
import { wecomLogger } from "./logger.js";

/** Bridge version stamped into the portal state event. */
export const BRIDGE_VERSION = "0.0.0";

/** Parsed CLI options. */
export interface BootArgs {
  generateRegistration: boolean;
  serve: boolean;
  port: number;
  homeserver: string;
  homeserverUrl: string;
  registrationPath: string | undefined;
  storePath: string;
}

/** Parse argv (hand-rolled; no dep). Unknown flags are ignored. */
export function parseArgs(argv: string[]): BootArgs {
  const opts: BootArgs = {
    generateRegistration: false,
    serve: false,
    port: ADAPTER.port,
    homeserver: "localhost",
    homeserverUrl: "http://127.0.0.1:8008",
    registrationPath: undefined,
    storePath: ":memory:",
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--generate-registration") opts.generateRegistration = true;
    else if (a === "serve") opts.serve = true;
    else if (a === "--port") opts.port = Number.parseInt(argv[++i] ?? "", 10) || opts.port;
    else if (a === "--homeserver") opts.homeserver = argv[++i] ?? opts.homeserver;
    else if (a === "--homeserver-url") opts.homeserverUrl = argv[++i] ?? opts.homeserverUrl;
    else if (a === "--registration") opts.registrationPath = argv[++i];
    else if (a === "--store") opts.storePath = argv[++i] ?? opts.storePath;
  }
  return opts;
}

/** Build the `registration.yaml` text for one appservice (pure). */
export function buildRegistrationYaml(opts: {
  platform: Platform;
  url: string;
  id?: string;
  asToken?: string;
  hsToken?: string;
}): string {
  const reg = generateRegistration({
    platform: opts.platform,
    url: opts.url,
    id: opts.id,
    asToken: opts.asToken,
    hsToken: opts.hsToken,
  });
  return serializeRegistration(reg);
}

/** The portal config for this bridge (E.2 defaults + identity). */
export function wecomPortalConfig(homeserver: string): PortalConfig {
  return {
    ...DEFAULT_PORTAL_CONFIG,
    homeserver,
    bridgeVersion: BRIDGE_VERSION,
    asBotMxid: asBotMxid(ADAPTER.platform, homeserver),
  };
}

export interface WecomRuntimeOptions {
  adapter: RemoteAdapter;
  client: MatrixClient;
  store: MappingStore;
  /** Only the `hs_token` is needed to verify inbound transactions. */
  registration: Pick<RegistrationFields, "hsToken">;
  homeserver: string;
  portalConfig?: PortalConfig;
  now?: () => number;
  rng?: () => number;
  log?: (message: string) => void;
  /** I.6 metrics registry (M6). When present, counters/gauges are populated. */
  metrics?: MetricsRegistry | undefined;
  /** Gate the Tier-2 `GET /metrics` route (default true when `metrics` is set). */
  metricsEnabled?: boolean | undefined;
  /** I.1 `/health` stall threshold in ms (M6). */
  healthStallThresholdMs?: number | undefined;
  /** G.3/I.11 control-room wiring (M6). */
  controlRoom?: ControlRoomRuntimeConfig | undefined;
  /** G.1 step-4a re-invite policy (M7). */
  reinvite?: ReinviteConfig | undefined;
}

/**
 * Compose the WeCom {@link BridgeRuntime} from injected pieces (adapter, client,
 * store). Pure: no network, so a test drives it with a fake transport +
 * `FakeMatrixClient`.
 */
export function createWecomRuntime(opts: WecomRuntimeOptions): BridgeRuntime {
  return createBridgeRuntime({
    adapter: opts.adapter,
    client: opts.client,
    store: opts.store,
    receiver: {
      hsToken: opts.registration.hsToken,
      platform: ADAPTER.platform,
      homeserver: opts.homeserver,
    },
    portalConfig: opts.portalConfig ?? wecomPortalConfig(opts.homeserver),
    now: opts.now,
    rng: opts.rng,
    log: opts.log,
    metrics: opts.metrics,
    metricsEnabled: opts.metricsEnabled,
    healthStallThresholdMs: opts.healthStallThresholdMs,
    controlRoom: opts.controlRoom,
    reinvite: opts.reinvite,
  });
}

/** Open the mapping store (`:memory:` → in-memory, else SQLite at the path). */
function openStore(path: string): MappingStore {
  return new SqliteMappingStore(path);
}

/**
 * I.11 `!wecom login` handler (M6). WeCom is credential-based (no interactive
 * login), so this is an honest notice: it reports the live connection state and
 * points the operator at the env knobs to re-authenticate. Never actionable text
 * (NOTICE-1: always `m.notice`, avoiding a bot↔bot loop).
 */
export function wecomLoginNotice(
  platform: string,
  connected: boolean,
): NoticeEvent {
  if (platform !== ADAPTER.platform) {
    return {
      msgtype: "m.notice",
      body: `This bridge does not manage the "${platform}" platform.`,
    };
  }
  return {
    msgtype: "m.notice",
    body:
      `WeCom uses credential-based authentication (no interactive login). ` +
      `Connection: ${connected ? "online" : "offline"}. To re-authenticate, ` +
      `update the WECOM_* credentials (WECOM_BOT_ID + WECOM_SECRET for ws mode, ` +
      `or WECOM_TOKEN + WECOM_ENCODING_AES_KEY for webhook mode) in the ` +
      `environment and restart the bridge.`,
  };
}

/** The live `serve` entrypoint (side-effecting). */
async function serve(opts: BootArgs): Promise<void> {
  if (!opts.registrationPath) {
    throw new Error("serve requires --registration <path>");
  }
  const logger = wecomLogger;
  // I.5 PID file: identity anchor for stop.sh (never kill on a port alone).
  const pidHandle = acquirePidFile(
    process.env,
    "wecom-bridge",
    process.pid,
    (m) => logger.info(m),
  );
  const reg = loadRegistration(opts.registrationPath);
  const config = loadWecomConfigFromEnv();
  const operator = loadOperatorConfigFromEnv();
  const membership = loadMembershipConfigFromEnv();
  const store = openStore(opts.storePath);
  const adapter = createWecomAdapter(config);
  const botUserId = asBotMxid(ADAPTER.platform, opts.homeserver);
  const intents = await createAppserviceIntentFactory({
    homeserverUrl: opts.homeserverUrl,
    asToken: reg.asToken,
    botUserId,
  });
  const client = new AppserviceMatrixClient({
    homeserver: opts.homeserver,
    botUserId,
    intents,
  });
  const metrics = createBridgeRegistry();
  const runtime = createWecomRuntime({
    adapter,
    client,
    store,
    registration: reg,
    homeserver: opts.homeserver,
    portalConfig: {
      ...wecomPortalConfig(opts.homeserver),
      autoInviteUsers: membership.autoInviteUsers,
    },
    reinvite: membership.reinvite,
    log: (m) => logger.info(m),
    metrics,
    metricsEnabled: operator.metricsPrometheusEnabled,
    healthStallThresholdMs: operator.healthStallThresholdMs,
    controlRoom: {
      authz: operator.authz,
      botUserId,
      login: (platform) =>
        wecomLoginNotice(platform, adapter.getStatus().connected),
      provisionAliasLocalpart: controlRoomAliasLocalpart(ADAPTER.platform),
    },
  });
  const port = await runtime.start(opts.port);
  logger.info(`appservice listening on 127.0.0.1:${port}`);
  let ticks = 0;
  const timer = setInterval(() => {
    void runtime
      .tick()
      .then(() => {
        ticks += 1;
        // I.6 Tier-1: a periodic compact k=v metrics line into the structured log.
        if (ticks % 30 === 0) {
          logger.info(`metrics ${runtime.metrics?.tier1Line() ?? ""}`);
        }
      })
      .catch((e) => logger.error(`tick error: ${String(e)}`));
  }, 1000);
  const shutdown = (): void => {
    clearInterval(timer);
    void runtime.stop().then(() => {
      store.close();
      pidHandle?.release();
      process.exit(0);
    });
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

/** CLI entry. */
export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  const opts = parseArgs(argv);
  if (opts.generateRegistration) {
    const url = `http://127.0.0.1:${opts.port}`;
    process.stdout.write(buildRegistrationYaml({ platform: ADAPTER.platform, url }));
    return;
  }
  await serve(opts);
}

// Run only when executed directly (not when imported by a test).
if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) {
  void main().catch((err) => {
    wecomLogger.error(`fatal: ${String(err)}`);
    process.exit(1);
  });
}
