/**
 * The bridge runtime composition (DESIGN.md Part L / G.1 + G.2).
 *
 * {@link BridgeRuntime} wires the five moving parts of one appservice bridge into
 * a single start/tick/stop lifecycle:
 *
 *   RemoteAdapter (platform)  --InboundMessage-->  InboundPipeline  --> MatrixClient
 *   Synapse --txn--> AppserviceRunner --MatrixEvent--> MatrixToRemoteHandler
 *        --> OutboundDispatcher (FIFO retry/backoff/breaker) --> RemoteAdapter.send
 *
 * Everything side-effecting is injected (client, store, adapter, clock, RNG), so a
 * runtime is fully drivable offline with a {@link FakeMatrixClient} + a fake
 * transport. {@link BridgeRuntime.tick} awaits all in-flight mapping work then
 * drains the outbound FIFO, giving tests a deterministic pump.
 */
import type { InboundMessage, RemoteAdapter } from "../types.js";
import type { MappingStore } from "../store.js";
import { Deduper } from "../dedup.js";
import { DEFAULT_PORTAL_CONFIG, type PortalConfig } from "../provisioning.js";
import { DEFAULT_MEDIA_CONFIG, type MediaConfig } from "../media.js";
import { DEFAULT_OUTBOX_CONFIG, type OutboxConfig } from "../outbox.js";
import type { MatrixClient } from "./client.js";
import { AppserviceRunner, type ReceiverConfig } from "./appservice.js";
import { OutboundDispatcher } from "./outbound.js";
import { InboundPipeline, MatrixToRemoteHandler, createAdapterSender } from "./pipeline.js";

export interface BridgeRuntimeDeps {
  /** The platform adapter (remote side). */
  adapter: RemoteAdapter;
  /** The Matrix homeserver client seam (live or fake). */
  client: MatrixClient;
  /** The durable mapping store. */
  store: MappingStore;
  /** The appservice receiver identity (hs_token, platform, homeserver). */
  receiver: ReceiverConfig;
  portalConfig?: PortalConfig | undefined;
  mediaConfig?: MediaConfig | undefined;
  outboxConfig?: OutboxConfig | undefined;
  /** Bound the in-process txnId LRU (H.4). */
  dedupCap?: number | undefined;
  now?: (() => number) | undefined;
  rng?: (() => number) | undefined;
  log?: ((message: string) => void) | undefined;
}

/** One composed appservice bridge (see module doc for the dataflow). */
export class BridgeRuntime {
  readonly inbound: InboundPipeline;
  readonly outbound: MatrixToRemoteHandler;
  readonly dispatcher: OutboundDispatcher;
  readonly runner: AppserviceRunner;
  readonly dedup: Deduper;
  private readonly adapter: RemoteAdapter;
  private readonly log: ((message: string) => void) | undefined;
  private readonly inboundInflight = new Set<Promise<void>>();

  constructor(deps: BridgeRuntimeDeps) {
    const now = deps.now ?? (() => Date.now());
    const rng = deps.rng ?? Math.random;
    this.adapter = deps.adapter;
    this.log = deps.log;
    this.dedup = new Deduper(deps.store);
    this.inbound = new InboundPipeline({
      client: deps.client,
      store: deps.store,
      dedup: this.dedup,
      portalConfig: deps.portalConfig ?? DEFAULT_PORTAL_CONFIG,
      mediaConfig: deps.mediaConfig ?? DEFAULT_MEDIA_CONFIG,
      now,
    });
    this.dispatcher = new OutboundDispatcher(
      deps.store,
      createAdapterSender(deps.adapter, { dedup: this.dedup, now }),
      deps.outboxConfig ?? DEFAULT_OUTBOX_CONFIG,
      now,
      rng,
    );
    this.outbound = new MatrixToRemoteHandler({
      client: deps.client,
      store: deps.store,
      dispatcher: this.dispatcher,
    });
    this.runner = new AppserviceRunner({
      cfg: deps.receiver,
      store: deps.store,
      handler: this.outbound,
      dedupCap: deps.dedupCap,
    });
    this.adapter.on("message", (m) => this.onInbound(m));
  }

  private onInbound(msg: InboundMessage): void {
    const task = this.inbound
      .handle(msg)
      .catch((err) => this.log?.(`inbound error: ${String(err)}`))
      .finally(() => this.inboundInflight.delete(task));
    this.inboundInflight.add(task);
  }

  /** Start the adapter and the appservice HTTP receiver; resolves with the port. */
  async start(port: number, hostname = "127.0.0.1"): Promise<number> {
    await this.adapter.start();
    return this.runner.start(port, hostname);
  }

  /** Await all in-flight inbound emits + outbound mappings. */
  async settle(): Promise<void> {
    await Promise.all([...this.inboundInflight]);
    await this.outbound.settle();
  }

  /** Settle pending work, then drain the outbound FIFO (retry/backoff/breaker). */
  async tick(): Promise<void> {
    await this.settle();
    await this.dispatcher.drain();
  }

  /** Stop the receiver and the adapter. */
  async stop(): Promise<void> {
    await this.runner.stop();
    await this.adapter.stop();
  }
}

/** Build a {@link BridgeRuntime}. */
export function createBridgeRuntime(deps: BridgeRuntimeDeps): BridgeRuntime {
  return new BridgeRuntime(deps);
}
