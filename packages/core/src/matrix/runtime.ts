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
import type { AdapterStatus, InboundMessage, Platform, RemoteAdapter } from "../types.js";
import type { MappingStore } from "../store.js";
import { Deduper } from "../dedup.js";
import {
  buildControlRoomCreationRequest,
  DEFAULT_PORTAL_CONFIG,
  type PortalConfig,
} from "../provisioning.js";
import {
  MembershipReconciler,
  DEFAULT_REINVITE_CONFIG,
  type ReinviteConfig,
  type ReinviteAlert,
} from "../membership.js";
import { DEFAULT_MEDIA_CONFIG, type MediaConfig } from "../media.js";
import { DEFAULT_OUTBOX_CONFIG, type OutboxConfig } from "../outbox.js";
import { computeHealth, type AdapterHealthInput, type HealthReport } from "../health.js";
import { BridgeMetrics, type MetricsRegistry } from "../metrics.js";
import type { ControlRoomAuthz, NoticeEvent } from "../control-room.js";
import type { MatrixClient } from "./client.js";
import { AppserviceRunner, type ReceiverConfig } from "./appservice.js";
import { OutboundDispatcher } from "./outbound.js";
import { InboundPipeline, MatrixToRemoteHandler, createAdapterSender } from "./pipeline.js";
import { ControlRoomDispatcher } from "./control-room-runtime.js";

export interface ControlRoomRuntimeConfig {
  /** I.11 authz config (control rooms, admins allowlist, PL minimums). */
  authz: ControlRoomAuthz;
  /** The AS bot MXID that owns the control room and posts `m.notice` feedback. */
  botUserId: string;
  /** Optional per-platform login-handler port (backs `!<platform> login`). */
  login?: ((platform: string) => NoticeEvent) | undefined;
  /**
   * When set AND `authz.controlRoomIds` is empty, provision (create/own) the
   * control room at {@link BridgeRuntime.start} under this canonical alias
   * localpart (`matrix-china-<label>-control`), then honor commands in it.
   */
  provisionAliasLocalpart?: string | undefined;
}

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
  /** I.6 metrics registry (M6). When present, counters/gauges are populated. */
  metrics?: MetricsRegistry | undefined;
  /** Gate the Tier-2 `GET /metrics` route (default true when `metrics` is set). */
  metricsEnabled?: boolean | undefined;
  /** G.3/I.11 control-room wiring (M6). When absent, no control room is honored. */
  controlRoom?: ControlRoomRuntimeConfig | undefined;
  /** G.1 step-4a re-invite policy (M7). Defaults to {@link DEFAULT_REINVITE_CONFIG}. */
  reinvite?: ReinviteConfig | undefined;
  /** I.1 stall threshold for `/health` (default 60_000 ms). */
  healthStallThresholdMs?: number | undefined;
  /** I.2 Synapse-reachability probe for `/health` (default: connected). */
  synapseConnected?: (() => boolean) | undefined;
  /** I.4 ffmpeg-presence probe for `/health` (default: present). */
  ffmpegPresent?: (() => boolean) | undefined;
}

/** One composed appservice bridge (see module doc for the dataflow). */
export class BridgeRuntime {
  readonly inbound: InboundPipeline;
  readonly outbound: MatrixToRemoteHandler;
  readonly dispatcher: OutboundDispatcher;
  readonly runner: AppserviceRunner;
  readonly dedup: Deduper;
  /** The per-bridge metrics facade (undefined when no registry was injected). */
  readonly metrics: BridgeMetrics | undefined;
  /** The control-room dispatcher (undefined when no control room was configured). */
  readonly controlRoom: ControlRoomDispatcher | undefined;
  private readonly adapter: RemoteAdapter;
  private readonly client: MatrixClient;
  private readonly store: MappingStore;
  private readonly portalCfg: PortalConfig;
  private readonly platform: Platform;
  private readonly now: () => number;
  private readonly log: ((message: string) => void) | undefined;
  private readonly controlRoomConfig: ControlRoomRuntimeConfig | undefined;
  /** G.1 step-4a membership reconciler (M7). */
  private readonly reconciler: MembershipReconciler;
  /** Latched step-4a alerts (capped operators / banned members), bounded. */
  private readonly reinviteAlerts: ReinviteAlert[] = [];
  private readonly stallThresholdMs: number;
  private readonly synapseConnected: () => boolean;
  private readonly ffmpegPresent: () => boolean;
  private lastConnected: boolean | undefined;
  private readonly inboundInflight = new Set<Promise<void>>();

  constructor(deps: BridgeRuntimeDeps) {
    const now = deps.now ?? (() => Date.now());
    const rng = deps.rng ?? Math.random;
    this.now = now;
    this.adapter = deps.adapter;
    this.client = deps.client;
    this.store = deps.store;
    this.platform = deps.receiver.platform;
    this.portalCfg = deps.portalConfig ?? DEFAULT_PORTAL_CONFIG;
    this.log = deps.log;
    this.controlRoomConfig = deps.controlRoom;
    this.reconciler = new MembershipReconciler(
      deps.reinvite ?? DEFAULT_REINVITE_CONFIG,
      now,
    );
    this.stallThresholdMs = deps.healthStallThresholdMs ?? 60_000;
    this.synapseConnected = deps.synapseConnected ?? (() => true);
    this.ffmpegPresent = deps.ffmpegPresent ?? (() => true);
    this.metrics = deps.metrics ? new BridgeMetrics(deps.metrics, this.platform) : undefined;
    const metricsEnabled = deps.metrics !== undefined && (deps.metricsEnabled ?? true);

    this.dedup = new Deduper(deps.store);
    this.inbound = new InboundPipeline({
      client: deps.client,
      store: deps.store,
      dedup: this.dedup,
      portalConfig: this.portalCfg,
      mediaConfig: deps.mediaConfig ?? DEFAULT_MEDIA_CONFIG,
      now,
      metrics: this.metrics,
      reconciler: this.reconciler,
      onReinviteAlert: (alert) => this.onReinviteAlert(alert),
    });
    this.dispatcher = new OutboundDispatcher(
      deps.store,
      createAdapterSender(deps.adapter, { dedup: this.dedup, now }),
      deps.outboxConfig ?? DEFAULT_OUTBOX_CONFIG,
      now,
      rng,
      this.metrics,
    );
    this.outbound = new MatrixToRemoteHandler({
      client: deps.client,
      store: deps.store,
      dispatcher: this.dispatcher,
      metrics: this.metrics,
    });
    this.controlRoom = this.buildControlRoom(deps.controlRoom);
    this.runner = new AppserviceRunner({
      cfg: deps.receiver,
      store: deps.store,
      handler: this.outbound,
      dedupCap: deps.dedupCap,
      controlRoom: this.controlRoom,
      health: () => this.health(),
      metrics: metricsEnabled ? () => this.metricsText() : undefined,
    });
    this.adapter.on("message", (m) => this.onInbound(m));
    this.adapter.on("status", (s) => this.onStatus(s));
  }

  private buildControlRoom(
    cfg: ControlRoomRuntimeConfig | undefined,
  ): ControlRoomDispatcher | undefined {
    if (!cfg) return undefined;
    return new ControlRoomDispatcher({
      client: this.client,
      botUserId: cfg.botUserId,
      authz: cfg.authz,
      getHealth: () => this.health(),
      listPortals: () => this.store.listPortals(),
      retryFailed: () => this.store.outboxRequeueFailed(this.now()),
      login: cfg.login,
      metrics: this.metrics,
      log: this.log,
    });
  }

  private onInbound(msg: InboundMessage): void {
    // I.3/I.6 Tier-1: a structured log line carrying the remote ids.
    this.log?.(
      `inbound platform=${msg.platform} remoteConversationId=${msg.remoteConversationId} remoteMessageId=${msg.remoteMessageId}`,
    );
    const task = this.inbound
      .handle(msg)
      .catch((err) => this.log?.(`inbound error: ${String(err)}`))
      .finally(() => this.inboundInflight.delete(task));
    this.inboundInflight.add(task);
  }

  /** Track adapter connectivity: the `connected` gauge + the disconnect counter. */
  private onStatus(status: AdapterStatus): void {
    this.metrics?.setConnected(status.connected);
    if (this.lastConnected === true && !status.connected) this.metrics?.disconnect();
    this.lastConnected = status.connected;
  }

  /**
   * G.1 step 4a: surface a capped/banned re-invite alert. Kept in a bounded list
   * (for `/health`/`!status`), written to the structured log (I.3: ids, never
   * secrets), and broadcast into the control room as an `m.notice` (NOTICE-1) so
   * an operator sees the invite was withheld instead of it silently looping.
   */
  private onReinviteAlert(alert: ReinviteAlert): void {
    this.reinviteAlerts.push(alert);
    if (this.reinviteAlerts.length > 100) {
      this.reinviteAlerts.splice(0, this.reinviteAlerts.length - 100);
    }
    this.log?.(
      `membership alert kind=${alert.kind} room=${alert.roomId} user=${alert.userId}`,
    );
    this.controlRoom?.broadcastNotice(alert.detail);
  }

  /** The latched G.1 step-4a membership alerts (capped operators / banned members). */
  membershipAlerts(): readonly ReinviteAlert[] {
    return [...this.reinviteAlerts];
  }

  /**
   * I.1 `/health`: fold the live adapter status + Synapse/ffmpeg probes into the
   * operator-facing report (the same shape `/health`, `!status`, and the systemd
   * watchdog consume).
   */
  health(): HealthReport {
    const status = this.adapter.getStatus();
    const adapter: AdapterHealthInput = {
      connected: status.connected,
      accounts: status.accounts,
    };
    if (status.lastEventAt !== undefined) adapter.lastEventAt = status.lastEventAt;
    if (status.lastError !== undefined) adapter.lastError = status.lastError;
    const adapters: Partial<Record<Platform, AdapterHealthInput>> = {};
    adapters[this.platform] = adapter;
    return computeHealth({
      synapse: this.synapseConnected(),
      ffmpeg: this.ffmpegPresent(),
      nowMs: this.now(),
      stallThresholdMs: this.stallThresholdMs,
      adapters,
    });
  }

  /** I.6 Tier-2: the Prometheus text exposition of the metrics registry. */
  metricsText(): string {
    return this.metrics ? this.metrics.serialize() : "";
  }

  /**
   * I.11: provision (create/own) the control room when configured to and none is
   * already known. The AS bot creates it under the reserved canonical alias (so
   * Synapse pushes operator commands to the bridge), invites the admins, and the
   * new room id is registered with the dispatcher. Idempotent: a no-op when
   * control rooms are already configured or provisioning was not requested.
   */
  private async provisionControlRoom(): Promise<void> {
    const cfg = this.controlRoomConfig;
    if (!cfg || !this.controlRoom || !cfg.provisionAliasLocalpart) return;
    if (cfg.authz.controlRoomIds.length > 0) return; // operator-managed
    try {
      const req = buildControlRoomCreationRequest(
        {
          aliasLocalpart: cfg.provisionAliasLocalpart,
          admins: cfg.authz.admins,
          minPlWrite: cfg.authz.minPlWrite,
        },
        this.portalCfg,
      );
      const roomId = await this.client.createRoom(req);
      this.controlRoom.addControlRoom(roomId);
      this.log?.(
        `control room provisioned room=${roomId} alias=#${cfg.provisionAliasLocalpart}`,
      );
    } catch (err) {
      this.log?.(`control-room provisioning failed: ${String(err)}`);
    }
  }

  /** Start the adapter and the appservice HTTP receiver; resolves with the port. */
  async start(port: number, hostname = "127.0.0.1"): Promise<number> {
    await this.adapter.start();
    this.metrics?.setConnected(this.adapter.getStatus().connected);
    await this.provisionControlRoom();
    return this.runner.start(port, hostname);
  }

  /** Await all in-flight inbound emits + outbound mappings + control-room replies. */
  async settle(): Promise<void> {
    await Promise.all([...this.inboundInflight]);
    await this.outbound.settle();
    await this.controlRoom?.settle();
  }

  /** Settle pending work, then drain the outbound FIFO (retry/backoff/breaker). */
  async tick(): Promise<void> {
    await this.settle();
    await this.dispatcher.drain();
    // Refresh the connection gauge each pump (adapters may not emit status).
    this.metrics?.setConnected(this.adapter.getStatus().connected);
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
