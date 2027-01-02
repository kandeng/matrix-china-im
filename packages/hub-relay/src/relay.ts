/**
 * Hub Relay orchestrator (design02 Parts G/H/I/S/T/U).
 *
 * Wires the pure pipeline ({@link normalizeInbound}, {@link routeHubEvent},
 * {@link classifyEcho}) to the durable store and the CS client:
 *
 *   - **portal → hub** (inbound merge): dedup → echo-suppress → normalize
 *     (text-only) → forward into the hub with single-layer attribution → record
 *     the `hub_map` bijection so replies can be routed back;
 *   - **hub → portal** (outbound reply): allow-list + strict `reply_to_only`
 *     routing → **GATED** send (M2, `outboundEnabled`) via the durable outbound
 *     state machine (Part I) → separate retry queue for Matrix-API failures only;
 *   - **startup adoption** (Part T): fail-closed identity/membership/portal-hint
 *     validation before the loop runs.
 *
 * The class is offline-testable: every collaborator (client, store, clock, rng,
 * logger) is injected, so a fake client drives the full pipeline with no network.
 */
import { createHash, randomUUID } from "node:crypto";
import type { Platform, RoomMemberState } from "@matrix-china-im/core";
import {
  buildInReplyTo,
  CircuitBreaker,
  DEFAULT_OUTBOX_CONFIG,
  interpretPortalState,
  PORTAL_STATE_EVENT_TYPE,
  backoffDelay,
  type OutboxConfig,
} from "@matrix-china-im/core";
import type { RelayConfig } from "./config.js";
import { classifyEcho, type OutboundCandidate } from "./correlation.js";
import type { Logger } from "./logger.js";
import { MatrixClientError, type MatrixClientPort } from "./matrix-client.js";
import { normalizeInbound } from "./normalize.js";
import { routeHubEvent, type RoutingDeps } from "./routing.js";
import type { HubMapRow, OutboundRow, RelayStore } from "./store/relay-store.js";
import { RELAY, type MatrixEvent, type PortalBinding } from "./types.js";

/** Lightweight in-process counters surfaced via `/health`. */
export interface RelayMetrics {
  portalEvents: number;
  forwarded: number;
  echoSuppressed: number;
  ambiguous: number;
  inboundIgnored: number;
  hubEvents: number;
  routed: number;
  gated: number;
  rejected: number;
  outboundIgnored: number;
  outboundSent: number;
  outboundFailed: number;
  deadLettered: number;
  errors: number;
}

function freshMetrics(): RelayMetrics {
  return {
    portalEvents: 0,
    forwarded: 0,
    echoSuppressed: 0,
    ambiguous: 0,
    inboundIgnored: 0,
    hubEvents: 0,
    routed: 0,
    gated: 0,
    rejected: 0,
    outboundIgnored: 0,
    outboundSent: 0,
    outboundFailed: 0,
    deadLettered: 0,
    errors: 0,
  };
}

export interface HubRelayDeps {
  config: RelayConfig;
  store: RelayStore;
  client: MatrixClientPort;
  logger: Logger;
  now?: () => number;
  rng?: () => number;
  outboxConfig?: OutboxConfig;
  /** Member-cache TTL (ms); defaults to 60s. */
  memberCacheTtlMs?: number;
}

export class HubRelay {
  private readonly cfg: RelayConfig;
  private readonly store: RelayStore;
  private readonly client: MatrixClientPort;
  private readonly log: Logger;
  private readonly now: () => number;
  private readonly rng: () => number;
  private readonly outbox: OutboxConfig;
  private readonly memberCacheTtlMs: number;
  private readonly metrics = freshMetrics();
  private readonly breaker: CircuitBreaker;
  private readonly memberCache = new Map<
    string,
    { members: RoomMemberState[]; fetchedAt: number }
  >();
  private readonly lastPortalEventAt = new Map<Platform, number>();

  constructor(deps: HubRelayDeps) {
    this.cfg = deps.config;
    this.store = deps.store;
    this.client = deps.client;
    this.log = deps.logger;
    this.now = deps.now ?? (() => Date.now());
    this.rng = deps.rng ?? Math.random;
    this.outbox = deps.outboxConfig ?? DEFAULT_OUTBOX_CONFIG;
    this.memberCacheTtlMs = deps.memberCacheTtlMs ?? 60_000;
    this.breaker = new CircuitBreaker({
      threshold: this.outbox.breakerThreshold,
      cooldownMs: this.outbox.breakerCooldownMs,
    });
  }

  getMetrics(): RelayMetrics {
    return { ...this.metrics };
  }

  /**
   * Per-platform "last portal event seen" (Part W). This is an OBSERVATIONAL
   * signal only: silence is NOT proof a bridge is offline (a quiet IM group is
   * legitimate). `/health` reports it as `lastEventAt`, never as a hard down-state.
   */
  portalLiveness(): Array<{ platform: Platform; lastEventAt: number | null }> {
    return this.cfg.portals.map((p) => ({
      platform: p.platform,
      lastEventAt: this.lastPortalEventAt.get(p.platform) ?? null,
    }));
  }

  private get hubRoomId(): string {
    // validateConfig guarantees exactly one hub room.
    return this.cfg.hubRoomIds[0];
  }

  portalBindingFor(roomId: string): PortalBinding | null {
    return this.cfg.portals.find((p) => p.portalRoomId === roomId) ?? null;
  }

  isHubRoom(roomId: string): boolean {
    return this.cfg.hubRoomIds.includes(roomId);
  }

  // --------------------------------------------------------------------------
  // Startup adoption (Part T — fail-closed).
  // --------------------------------------------------------------------------

  /**
   * Validate identity, membership, and portal hints before the loop runs. Throws
   * on ANY unmet precondition (fail-closed): the relay refuses to start rather
   * than risk mis-routing or a double-adopted hub.
   */
  async adopt(): Promise<void> {
    const me = await this.client.whoami();
    if (me.userId !== this.cfg.botMxid) {
      throw new Error(
        `token identity mismatch: whoami=${me.userId} but bot_mxid=${this.cfg.botMxid}`,
      );
    }

    const joined = new Set(await this.client.getJoinedRooms());
    if (!joined.has(this.hubRoomId)) {
      throw new Error(`bot is not a member of the hub room ${this.hubRoomId} (Part T)`);
    }

    for (const p of this.cfg.portals) {
      if (!joined.has(p.portalRoomId)) {
        throw new Error(`bot is not a member of portal ${p.portalRoomId} (Part T)`);
      }
      const hint = interpretPortalState(
        await this.client.getStateEvent(p.portalRoomId, PORTAL_STATE_EVENT_TYPE, ""),
      );
      if (hint.platform !== null && hint.platform !== p.platform) {
        throw new Error(
          `portal ${p.portalRoomId} hint platform "${hint.platform}" != configured "${p.platform}" (Part T)`,
        );
      }
      if (
        p.remoteConversationId !== undefined &&
        hint.remoteConversationId !== null &&
        hint.remoteConversationId !== p.remoteConversationId
      ) {
        throw new Error(
          `portal ${p.portalRoomId} hint conversation "${hint.remoteConversationId}" != configured "${p.remoteConversationId}" (Part T)`,
        );
      }
      // Encryption is only fatal once media reuse is enabled (Part F/T); media is
      // disabled in the MVP, so warn rather than refuse.
      const enc = await this.client.getStateEvent(p.portalRoomId, "m.room.encryption", "");
      if (enc !== null) {
        this.log.warn(`portal ${p.portalRoomId} is encrypted; media reuse will require decryption (Part T)`);
      }
      this.store.putHubPortal({
        hubRoomId: p.hubRoomId,
        portalRoomId: p.portalRoomId,
        platform: p.platform,
        remoteConversationId: p.remoteConversationId ?? null,
      });
    }

    // Idempotent hub-state stamp (Part T): never re-adopt an existing hub.
    if (this.store.getHubState(this.hubRoomId) === null) {
      const tokenFingerprint = createHash("sha256")
        .update(this.cfg.accessToken, "utf8")
        .digest("hex")
        .slice(0, 16);
      await this.client.sendStateEvent(this.hubRoomId, RELAY.hubStateEventType, "", {
        adopted_by: this.cfg.botMxid,
        adopted_at: this.now(),
        portals: this.cfg.portals.map((p) => p.portalRoomId),
      });
      this.store.putHubState({
        hubRoomId: this.hubRoomId,
        createdBy: this.cfg.botMxid,
        createdAt: this.now(),
        botTokenId: tokenFingerprint,
      });
      this.log.info(`hub ${this.hubRoomId} adopted (state stamped)`);
    } else {
      this.log.info(`hub ${this.hubRoomId} already adopted (idempotent)`);
    }
  }

  // --------------------------------------------------------------------------
  // Event dispatch.
  // --------------------------------------------------------------------------

  /** Top-level `/sync` handler: dedup + room-classify + dispatch. */
  async handleEvent(roomId: string, event: MatrixEvent): Promise<void> {
    if (this.store.hasSeen(event.event_id)) return;
    this.store.markSeen(event.event_id, this.now());

    const binding = this.portalBindingFor(roomId);
    if (binding !== null) {
      await this.handlePortalEvent(binding, event);
      return;
    }
    if (this.isHubRoom(roomId)) {
      await this.handleHubEvent(roomId, event);
      return;
    }
    this.log.debug(`event ${event.event_id} in unbound room ${roomId}; ignored`);
  }

  private async portalMembers(portalRoomId: string): Promise<RoomMemberState[]> {
    const cached = this.memberCache.get(portalRoomId);
    const t = this.now();
    if (cached !== undefined && t - cached.fetchedAt < this.memberCacheTtlMs) {
      return cached.members;
    }
    const members = await this.client.getJoinedMembers(portalRoomId);
    this.memberCache.set(portalRoomId, { members, fetchedAt: t });
    return members;
  }

  /** portal → hub: echo-suppress, normalize (text-only), forward, record bijection. */
  async handlePortalEvent(binding: PortalBinding, event: MatrixEvent): Promise<void> {
    this.metrics.portalEvents++;
    this.lastPortalEventAt.set(binding.platform, this.now());

    // Echo suppression (Part G): the definitive key is the portal event id Synapse
    // returned for our own gated send (step 3); classifyEcho runs the full ladder.
    const prior = this.store.getOutboundByPortalEvent(event.event_id);
    const candidates: OutboundCandidate[] = prior
      ? [
          {
            hubEventId: prior.hubEventId,
            portalRoomId: prior.portalRoomId,
            platform: prior.platform,
            correlationId: prior.correlationId,
            outboundRemoteMessageId: prior.outboundRemoteMessageId,
            portalEventId: prior.portalEventId,
            createdAt: prior.createdAt,
          },
        ]
      : [];
    const probe = {
      portalEventId: event.event_id,
      sender: event.sender,
      body: typeof event.content.body === "string" ? event.content.body : "",
      originServerTs: event.origin_server_ts,
    };
    const classification = classifyEcho(probe, candidates);
    if (classification.kind === "echo") {
      this.metrics.echoSuppressed++;
      if (prior) {
        this.store.updateOutbound(prior.hubEventId, { state: "echo_suppressed" });
      }
      this.log.debug(`suppressed echo of ${event.event_id} (ladder step ${classification.step})`);
      return;
    }
    if (classification.kind === "ambiguous") {
      // Part G: NEVER auto-suppress an ambiguous match — log and let it through.
      this.metrics.ambiguous++;
      this.log.warn(`ambiguous echo for ${event.event_id}: ${classification.reason}; letting through`);
    }

    const members = await this.portalMembers(binding.portalRoomId);
    const profile = await this.client.getProfileDisplayName(event.sender).catch(() => null);
    const normalized = normalizeInbound(
      event,
      {
        portalRoomId: binding.portalRoomId,
        platform: binding.platform,
        hubRoomId: binding.hubRoomId,
        remoteConversationId: binding.remoteConversationId ?? null,
        members,
      },
      {
        attributionFormat: this.cfg.attributionFormat,
        ...(profile !== null ? { profileDisplayName: profile } : {}),
        resolvePortalEventToHub: (portalEventId) =>
          this.store.getHubMapByPortalEvent(portalEventId)?.hubEventId ?? null,
      },
    );

    if (normalized.kind === "ignore") {
      this.metrics.inboundIgnored++;
      // Part S: never silently drop — log every ignore (media suppression is loud).
      if (normalized.mediaSuppressed === true) {
        this.log.info(`media ${normalized.portalEventId} suppressed (MVP text-only, Part F)`);
      } else {
        this.log.debug(`inbound ${normalized.portalEventId} ignored: ${normalized.reason}`);
      }
      return;
    }

    const content: Record<string, unknown> = {
      msgtype: "m.text",
      body: normalized.attributedBody,
    };
    if (normalized.relatesTo !== null) content["m.relates_to"] = normalized.relatesTo;

    const txnId = `hubfwd_${normalized.portalEventId}`;
    const res = await this.client.sendEvent(binding.hubRoomId, "m.room.message", content, txnId);

    const row: HubMapRow = {
      portalEventId: normalized.portalEventId,
      hubEventId: res.eventId,
      portalRoomId: binding.portalRoomId,
      hubRoomId: binding.hubRoomId,
      platform: binding.platform,
      remoteConversationId: normalized.remoteConversationId,
      createdAt: this.now(),
    };
    this.store.putHubMap(row);
    this.metrics.forwarded++;
    this.log.debug(`forwarded ${normalized.portalEventId} -> hub ${res.eventId}`);
  }

  /** hub → portal: allow-list + strict reply-to routing + GATED outbound (M2). */
  async handleHubEvent(hubRoomId: string, event: MatrixEvent): Promise<void> {
    this.metrics.hubEvents++;
    const deps: RoutingDeps = {
      botMxid: this.cfg.botMxid,
      allowedHubSenders: this.cfg.allowedHubSenders,
      allowBots: this.cfg.allowBots,
      defaultTarget: this.cfg.routing.defaultTarget,
      rejectUnroutable: this.cfg.routing.rejectUnroutable,
      portals: this.cfg.portals,
      resolveHubEvent: (hubEventId) => this.store.getHubMapByHubEvent(hubEventId),
    };
    const decision = routeHubEvent({ hubEvent: event, hubRoomId }, deps);

    if (decision.kind === "ignore") {
      this.metrics.outboundIgnored++;
      this.log.debug(`hub ${event.event_id} ignored: ${decision.reason}`);
      return;
    }
    if (decision.kind === "reject") {
      this.metrics.rejected++;
      await this.client
        .sendEvent(
          hubRoomId,
          "m.room.message",
          { msgtype: "m.notice", body: decision.notice },
          `hubnotice_${decision.hubEventId}`,
        )
        .catch((err) => {
          this.metrics.errors++;
          this.log.error(`failed to post unroutable notice: ${String(err)}`);
        });
      this.log.info(`hub ${event.event_id} rejected: ${decision.reason}`);
      return;
    }

    // route:
    if (!this.cfg.outboundEnabled) {
      // M2 GATE (Part Z): the hub→portal send path is disabled until the Part P
      // spike passes. Record the decision but never send to a portal.
      this.metrics.gated++;
      this.log.info(
        `M2 outbound gated: would route hub ${event.event_id} -> ${decision.portalRoomId} (${decision.platform}); outbound_enabled=false`,
      );
      return;
    }

    await this.dispatchOutbound(decision);
  }

  /** Enqueue (durable) then attempt the portal send (Part I state machine). */
  private async dispatchOutbound(route: {
    portalRoomId: string;
    platform: Platform;
    replyToPortalEventId: string | null;
    hubEventId: string;
    sender: string;
    body: string;
  }): Promise<void> {
    const t = this.now();
    const correlationId = `relay_${randomUUID()}`;
    const row: OutboundRow = {
      hubEventId: route.hubEventId,
      portalRoomId: route.portalRoomId,
      platform: route.platform,
      originalHubSender: route.sender,
      originalHubEventId: route.hubEventId,
      correlationId,
      outboundRemoteMessageId: null,
      portalEventId: null,
      state: "queued",
      attempts: 0,
      nextAttemptAt: t,
      createdAt: t,
    };
    this.store.enqueueOutbound(row);
    await this.attemptSend(row, route.replyToPortalEventId, route.body);
  }

  /** One send attempt against the portal room, transitioning the outbound row. */
  private async attemptSend(
    row: OutboundRow,
    replyToPortalEventId: string | null,
    body: string,
  ): Promise<void> {
    if (!this.breaker.allow(this.now())) {
      this.log.warn(`circuit open; deferring outbound ${row.hubEventId}`);
      return;
    }
    const content: Record<string, unknown> = { msgtype: "m.text", body };
    // No attribution prefix on the outbound→portal direction: the bridge already
    // prefixes with the relay bot's display name (Part K — avoid a double prefix).
    const relates = buildInReplyTo(replyToPortalEventId);
    if (relates !== null) content["m.relates_to"] = relates;

    try {
      const res = await this.client.sendEvent(
        row.portalRoomId,
        "m.room.message",
        content,
        row.correlationId, // stable txnId => idempotent across retries
      );
      // MVP may assert at most posted_to_portal (Part L); delivered_to_im is not
      // claimable without an echo/receipt signal.
      this.store.updateOutbound(row.hubEventId, {
        state: "posted_to_portal",
        portalEventId: res.eventId,
        attempts: row.attempts + 1,
      });
      this.breaker.onSuccess();
      this.metrics.outboundSent++;
      this.log.debug(`outbound ${row.hubEventId} -> ${row.portalRoomId} posted (${res.eventId})`);
    } catch (err) {
      this.breaker.onFailure(this.now());
      const attempts = row.attempts + 1;
      const retriable = err instanceof MatrixClientError ? err.retriable : false;
      if (!retriable || attempts >= this.outbox.maxAttempts) {
        this.store.updateOutbound(row.hubEventId, { state: "failed_terminal", attempts });
        this.store.addDeadLetter(
          JSON.stringify({ hubEventId: row.hubEventId, portalRoomId: row.portalRoomId }),
          String(err),
          this.now(),
        );
        this.metrics.deadLettered++;
        this.log.error(`outbound ${row.hubEventId} terminal failure: ${String(err)}`);
      } else {
        const delay = backoffDelay(attempts, this.outbox, this.rng);
        this.store.updateOutbound(row.hubEventId, {
          state: "failed_retriable",
          attempts,
          nextAttemptAt: this.now() + delay,
        });
        this.metrics.outboundFailed++;
        this.log.warn(`outbound ${row.hubEventId} retriable failure (attempt ${attempts}): ${String(err)}`);
      }
    }
  }

  /**
   * Separate retry queue (Part I): drains due outbound rows and retries
   * **Matrix-API failures only**. The bridge owns IM-side delivery; a missing echo
   * must NOT trigger a resend (that would duplicate the IM message).
   */
  async drainOutbound(): Promise<void> {
    if (!this.cfg.outboundEnabled) return;
    const due = this.store.listOutboundDue(this.now(), 50);
    for (const row of due) {
      if (!this.breaker.allow(this.now())) break;
      const hubEvent = await this.client
        .getRoomEvent(this.hubRoomId, row.originalHubEventId)
        .catch(() => null);
      const body =
        hubEvent !== null && typeof hubEvent.content.body === "string"
          ? hubEvent.content.body
          : null;
      if (body === null) {
        this.store.updateOutbound(row.hubEventId, { state: "failed_terminal" });
        this.store.addDeadLetter(
          JSON.stringify({ hubEventId: row.hubEventId }),
          "original hub event body unavailable for retry",
          this.now(),
        );
        this.metrics.deadLettered++;
        continue;
      }
      // Re-derive the reply target from the stored hub_map (best effort).
      const mapped = this.store.getHubMapByHubEvent(row.originalHubEventId);
      await this.attemptSend(row, mapped?.portalEventId ?? null, body);
    }
  }
}
