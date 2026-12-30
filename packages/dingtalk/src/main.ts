#!/usr/bin/env node
/**
 * DingTalk bridge boot (DESIGN.md Part L / M5 Batch C).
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
 * {@link createDingtalkRuntime}) are exported and unit-tested offline with fakes;
 * only {@link main} touches the process/network.
 */
import {
  asBotMxid,
  createAppserviceIntentFactory,
  createBridgeRuntime,
  AppserviceMatrixClient,
  BridgeRuntime,
  DEFAULT_PORTAL_CONFIG,
  generateRegistration,
  loadRegistration,
  serializeRegistration,
  SqliteMappingStore,
  type MatrixClient,
  type MappingStore,
  type Platform,
  type PortalConfig,
  type RemoteAdapter,
  type RegistrationFields,
} from "@matrix-china-im/core";
import { createDingtalkAdapter } from "./adapter.js";
import { loadDingtalkConfigFromEnv } from "./config.js";
import { ADAPTER } from "./index.js";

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
export function dingtalkPortalConfig(homeserver: string): PortalConfig {
  return {
    ...DEFAULT_PORTAL_CONFIG,
    homeserver,
    bridgeVersion: BRIDGE_VERSION,
    asBotMxid: asBotMxid(ADAPTER.platform, homeserver),
  };
}

export interface DingtalkRuntimeOptions {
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
}

/**
 * Compose the DingTalk {@link BridgeRuntime} from injected pieces (adapter, client,
 * store). Pure: no network, so a test drives it with a fake transport +
 * `FakeMatrixClient`.
 */
export function createDingtalkRuntime(opts: DingtalkRuntimeOptions): BridgeRuntime {
  return createBridgeRuntime({
    adapter: opts.adapter,
    client: opts.client,
    store: opts.store,
    receiver: {
      hsToken: opts.registration.hsToken,
      platform: ADAPTER.platform,
      homeserver: opts.homeserver,
    },
    portalConfig: opts.portalConfig ?? dingtalkPortalConfig(opts.homeserver),
    now: opts.now,
    rng: opts.rng,
    log: opts.log,
  });
}

/** Open the mapping store (`:memory:` → in-memory, else SQLite at the path). */
function openStore(path: string): MappingStore {
  return new SqliteMappingStore(path);
}

/** The live `serve` entrypoint (side-effecting). */
async function serve(opts: BootArgs): Promise<void> {
  if (!opts.registrationPath) {
    throw new Error("serve requires --registration <path>");
  }
  const reg = loadRegistration(opts.registrationPath);
  const config = loadDingtalkConfigFromEnv();
  const store = openStore(opts.storePath);
  const adapter = createDingtalkAdapter(config);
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
  const runtime = createDingtalkRuntime({
    adapter,
    client,
    store,
    registration: reg,
    homeserver: opts.homeserver,
    log: (m) => process.stderr.write(`[dingtalk] ${m}\n`),
  });
  const port = await runtime.start(opts.port);
  process.stderr.write(`[dingtalk] appservice listening on 127.0.0.1:${port}\n`);
  const timer = setInterval(() => {
    void runtime.tick().catch((e) => process.stderr.write(`[dingtalk] tick error: ${String(e)}\n`));
  }, 1000);
  const shutdown = (): void => {
    clearInterval(timer);
    void runtime.stop().then(() => {
      store.close();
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
    process.stderr.write(`[dingtalk] fatal: ${String(err)}\n`);
    process.exit(1);
  });
}
