/**
 * The two bridge pipelines (DESIGN.md G.1 inbound / G.2 outbound).
 *
 * - {@link InboundPipeline} (remote -> Matrix): consumes a core `InboundMessage`
 *   emitted by a `RemoteAdapter`, then performs DEDUP-1, portal ensure (ID-2 +
 *   E.2 create-room), ghost provisioning (ID-1 register/profile/invite), and the
 *   timeline emit (text + MEDIA-* gated media with F.3 clean-rejection notices),
 *   recording the event mapping for QUOTE-1 reply resolution.
 * - {@link MatrixToRemoteHandler} (Matrix -> remote): the `OutboundHandler` the
 *   {@link AppserviceRunner} dispatches admitted events to. It maps a Matrix
 *   `m.room.message` onto a core `OutboundMessage` — resolving the sender display
 *   name (G.4), downloading any MXC media (F.1 outbound step 2), and reverse-mapping
 *   `m.relates_to` (QUOTE-3) — then enqueues it into the FIFO {@link OutboundDispatcher}
 *   which drains to `RemoteAdapter.send` with retry/backoff/breaker (G.2 step 7).
 *
 * Both are pure composition over the injectable {@link MatrixClient} /
 * {@link MappingStore} / clock, so the whole bridge runs offline against fakes
 * (DESIGN.md Part L verifier).
 */
import type {
  InboundMessage,
  MediaAttachment,
  OutboundMessage,
  Platform,
  RemoteAdapter,
  SendResult,
} from "../types.js";
import type { MappingStore, PortalRow } from "../store.js";
import { Deduper } from "../dedup.js";
import {
  buildPortalCreationRequest,
  buildGhostProvisioning,
  commitPortal,
  commitGhost,
  type PortalConfig,
} from "../provisioning.js";
import type { MembershipReconciler, ReinviteAlert } from "../membership.js";
import {
  sniffMimeType,
  buildMediaInfo,
  buildMediaEventContent,
  buildMediaFailureNotice,
  checkMediaSize,
  checkMimeAllowed,
  parseMxc,
  DEFAULT_MEDIA_CONFIG,
  type MediaConfig,
  type MediaFailureCode,
} from "../media.js";
import { buildInReplyTo, reverseMapReply } from "../relates.js";
import { resolveSenderDisplayName, type RoomMemberState } from "../sender-prefix.js";
import type { BridgeMetrics } from "../metrics.js";
import type { MatrixClient } from "./client.js";
import { type MatrixEvent, isRoomMessage, msgtype, body } from "./appservice.js";
import type { OutboundHandler } from "./appservice.js";
import { OutboundDispatcher } from "./outbound.js";

/// ---------------------------------------------------------------------------
/// Inbound (remote -> Matrix).
/// ---------------------------------------------------------------------------

export interface InboundPipelineDeps {
  client: MatrixClient;
  store: MappingStore;
  dedup: Deduper;
  portalConfig: PortalConfig;
  mediaConfig?: MediaConfig;
  now?: () => number;
  /** Optional I.6 metrics facade (message-in / dedup-drop / media-failure). */
  metrics?: BridgeMetrics | undefined;
  /** G.1 step 4a membership reconciler (M7). When absent, no re-invite healing. */
  reconciler?: MembershipReconciler | undefined;
  /** Sink for step-4a alerts (capped operator / banned member). */
  onReinviteAlert?: ((alert: ReinviteAlert) => void) | undefined;
}

/**
 * G.1: the remote -> Matrix pipeline. One {@link InboundMessage} in; the portal is
 * ensured, the ghost provisioned, and the message (text + media) emitted into the
 * portal as the ghost. Idempotent under DEDUP-1 replay.
 */
export class InboundPipeline {
  private readonly client: MatrixClient;
  private readonly store: MappingStore;
  private readonly dedup: Deduper;
  private readonly portalCfg: PortalConfig;
  private readonly mediaCfg: MediaConfig;
  private readonly now: () => number;
  private readonly metrics: BridgeMetrics | undefined;
  private readonly reconciler: MembershipReconciler | undefined;
  private readonly onReinviteAlert: ((alert: ReinviteAlert) => void) | undefined;

  constructor(deps: InboundPipelineDeps) {
    this.client = deps.client;
    this.store = deps.store;
    this.dedup = deps.dedup;
    this.portalCfg = deps.portalConfig;
    this.mediaCfg = deps.mediaConfig ?? DEFAULT_MEDIA_CONFIG;
    this.now = deps.now ?? (() => Date.now());
    this.metrics = deps.metrics;
    this.reconciler = deps.reconciler;
    this.onReinviteAlert = deps.onReinviteAlert;
  }

  /** Process one inbound message end-to-end. */
  async handle(msg: InboundMessage): Promise<void> {
    const now = this.now();
    // DEDUP-1: an inbound replay within TTL is a no-op.
    if (this.dedup.isInboundDuplicate(msg.platform, msg.remoteMessageId, now)) {
      this.metrics?.dedupDropped();
      return;
    }
    this.metrics?.messageIn();

    const { roomId, created } = await this.ensurePortal(msg, now);
    // G.1 step 4a: heal membership drift on an existing portal. The creating
    // inbound is skipped — portal creation already applied the E.2 invite list.
    if (!created) await this.reconcileMembership(roomId);
    const ghost = await this.ensureGhost(msg, roomId, now);

    const replyTo = this.resolveReply(msg);

    if (msg.text !== undefined && msg.text.length > 0) {
      const content: Record<string, unknown> = { msgtype: "m.text", body: msg.text };
      if (replyTo) content["m.relates_to"] = replyTo;
      const eventId = await this.client.sendEvent(roomId, ghost, "m.room.message", content);
      this.recordMapping(msg.platform, msg.remoteMessageId, eventId, now);
    }

    for (const att of msg.media ?? []) {
      await this.emitMedia(roomId, ghost, msg, att, replyTo, now);
    }

    this.dedup.markInbound(msg.platform, msg.remoteMessageId, now);
  }

  /** QUOTE-1: resolve a remote reply target to an `m.relates_to` (or null). */
  private resolveReply(msg: InboundMessage): { "m.in_reply_to": { event_id: string } } | null {
    if (msg.replyToRemoteMessageId === undefined) return null;
    return buildInReplyTo(
      this.store.getMatrixEventId(msg.platform, msg.replyToRemoteMessageId),
    );
  }

  private recordMapping(
    platform: Platform,
    remoteMessageId: string,
    matrixEventId: string,
    now: number,
  ): void {
    this.store.putEventMapping({
      platform,
      remoteMessageId,
      matrixEventId,
      direction: "in",
      createdAt: now,
    });
  }

  /** ID-2: find or create the portal room; commit the bijection. */
  private async ensurePortal(
    msg: InboundMessage,
    now: number,
  ): Promise<{ roomId: string; created: boolean }> {
    const existing = this.store.getPortalByRemote(msg.platform, msg.remoteConversationId);
    if (existing) return { roomId: existing.matrixRoomId, created: false };
    const req = buildPortalCreationRequest(
      {
        platform: msg.platform,
        remoteConversationId: msg.remoteConversationId,
        conversationName: msg.conversationName,
        isGroup: msg.isGroup,
      },
      this.portalCfg,
    );
    const roomId = await this.client.createRoom(req);
    const { row, created } = commitPortal(this.store, {
      platform: msg.platform,
      remoteConversationId: msg.remoteConversationId,
      matrixRoomId: roomId,
      createdAt: now,
    });
    return { roomId: row.matrixRoomId, created };
  }

  /**
   * G.1 step 4a: reconcile the portal's desired membership (`autoInviteUsers`)
   * against its current joined/invited set and re-invite whoever is missing. The
   * pure {@link MembershipReconciler} decides *who* (uncapped DSH-Movie bot,
   * capped operators, never a banned member); this executes the `getMembers` /
   * idempotent `invite` calls and forwards any alerts. A no-op when no reconciler
   * is wired or the roster is empty.
   */
  private async reconcileMembership(roomId: string): Promise<void> {
    if (!this.reconciler) return;
    const desired = Object.keys(this.portalCfg.autoInviteUsers);
    if (desired.length === 0) return;
    const current = await this.client.getMembers(roomId);
    const { invite, alerts } = this.reconciler.plan(roomId, desired, current);
    for (const userId of invite) {
      await this.client.invite(roomId, userId);
    }
    for (const alert of alerts) this.onReinviteAlert?.(alert);
  }

  /** ID-1: provision (once) the ghost for the remote sender; return its MXID. */
  private async ensureGhost(msg: InboundMessage, roomId: string, now: number): Promise<string> {
    const prov = buildGhostProvisioning(
      msg.platform,
      msg.remoteSenderId,
      this.portalCfg.homeserver,
      { displayName: msg.senderName, avatarUrl: null },
    );
    const existing = this.store.getGhost(msg.platform, msg.remoteSenderId);
    if (!existing) {
      await this.client.registerUser(prov.register);
      await this.client.setDisplayName(prov.mxid, prov.displayName);
      await this.client.invite(roomId, prov.mxid);
    }
    commitGhost(this.store, {
      platform: msg.platform,
      remoteUserId: msg.remoteSenderId,
      matrixUserId: prov.mxid,
      displayName: prov.displayName,
      avatarUrl: null,
      nowMs: now,
    });
    return prov.mxid;
  }

  /** F.1 inbound step 4 + MEDIA-*: gate, upload, and emit one attachment. */
  private async emitMedia(
    roomId: string,
    ghost: string,
    msg: InboundMessage,
    att: MediaAttachment,
    replyTo: { "m.in_reply_to": { event_id: string } } | null,
    now: number,
  ): Promise<void> {
    const size = checkMediaSize(att.data.length, this.mediaCfg);
    if (!size.ok) {
      await this.emitFailure(roomId, ghost, size.error, att, msg);
      return;
    }
    const mime = sniffMimeType(att.data);
    const allowed = checkMimeAllowed(mime, this.mediaCfg);
    if (!allowed.ok || mime === null) {
      await this.emitFailure(roomId, ghost, allowed.ok ? "unsupported_codec" : allowed.error, att, msg);
      return;
    }
    try {
      const mxc = await this.client.uploadMedia(ghost, mime, att.data);
      const info = buildMediaInfo(mime, att.data.length);
      const content = buildMediaEventContent(mxc, att.filename, info) as unknown as Record<string, unknown>;
      if (replyTo) content["m.relates_to"] = replyTo;
      const eventId = await this.client.sendEvent(roomId, ghost, "m.room.message", content);
      this.recordMapping(msg.platform, msg.remoteMessageId, eventId, now);
    } catch {
      await this.emitFailure(roomId, ghost, "upload_failed", att, msg);
    }
  }

  /** F.3 / NOTICE-1: a clean `m.notice` placeholder carrying the media_error field. */
  private async emitFailure(
    roomId: string,
    ghost: string,
    code: MediaFailureCode,
    att: MediaAttachment,
    msg: InboundMessage,
  ): Promise<void> {
    const notice = buildMediaFailureNotice(code, {
      filename: att.filename,
      remoteMessageId: msg.remoteMessageId,
      sizeBytes: att.data.length,
      limitBytes: this.mediaCfg.maxBytes,
    });
    this.metrics?.mediaFailure(code);
    await this.client.sendEvent(
      roomId,
      ghost,
      "m.room.message",
      notice as unknown as Record<string, unknown>,
    );
  }
}

/// ---------------------------------------------------------------------------
/// Outbound (Matrix -> remote).
/// ---------------------------------------------------------------------------

export interface MatrixToRemoteDeps {
  client: MatrixClient;
  store: MappingStore;
  dispatcher: OutboundDispatcher;
  /** Sender display-name cap (G.4 / SANITIZE). Default 100. */
  maxLength?: number;
  /** Optional I.6 metrics facade (message-out). */
  metrics?: BridgeMetrics | undefined;
}

const MEDIA_MSGTYPES = new Set(["m.image", "m.video", "m.audio", "m.file"]);

/** Extract the `m.relates_to.m.in_reply_to.event_id`, if present. */
function inReplyToEventId(event: MatrixEvent): string | null {
  const relates = event.content["m.relates_to"];
  if (!relates || typeof relates !== "object") return null;
  const reply = (relates as Record<string, unknown>)["m.in_reply_to"];
  if (!reply || typeof reply !== "object") return null;
  const id = (reply as Record<string, unknown>).event_id;
  return typeof id === "string" ? id : null;
}

/**
 * G.2 step 4-7: the outbound handler. Maps an admitted Matrix `m.room.message`
 * onto a core `OutboundMessage` and enqueues it into the FIFO dispatcher (which
 * drains to `RemoteAdapter.send`). Mapping is async (MXC download + display-name
 * resolution), so {@link handle} fires it and tracks it; {@link settle} awaits all
 * in-flight mappings so a test/drain loop is deterministic.
 */
export class MatrixToRemoteHandler implements OutboundHandler {
  private readonly client: MatrixClient;
  private readonly store: MappingStore;
  private readonly dispatcher: OutboundDispatcher;
  private readonly maxLength: number;
  private readonly metrics: BridgeMetrics | undefined;
  private readonly inflight = new Set<Promise<void>>();

  constructor(deps: MatrixToRemoteDeps) {
    this.client = deps.client;
    this.store = deps.store;
    this.dispatcher = deps.dispatcher;
    this.maxLength = deps.maxLength ?? 100;
    this.metrics = deps.metrics;
  }

  /** {@link OutboundHandler} contract: kick off the async map + enqueue. */
  handle(portal: PortalRow, event: MatrixEvent): void {
    const task = this.map(portal, event)
      .then((out) => {
        if (out) {
          this.dispatcher.enqueue(
            portal.platform,
            portal.remoteConversationId,
            encodeOutboundPayload(out),
          );
          this.metrics?.messageOut();
        }
      })
      .catch(() => {
        // A mapping failure drops the event; the transaction is already ACKed 200.
      })
      .finally(() => {
        this.inflight.delete(task);
      });
    this.inflight.add(task);
  }

  /** Await all in-flight mappings (test/drain determinism). */
  async settle(): Promise<void> {
    await Promise.all([...this.inflight]);
  }

  /** Map one Matrix event onto an `OutboundMessage` (null when nothing to send). */
  async map(portal: PortalRow, event: MatrixEvent): Promise<OutboundMessage | null> {
    if (!isRoomMessage(event)) return null;

    const memberName = await this.client.getRoomMemberDisplayName(portal.matrixRoomId, event.sender);
    const roomMembers: RoomMemberState[] = [{ mxid: event.sender, displayName: memberName }];
    const profileName = await this.client.getDisplayName(event.sender);
    const senderDisplayName = resolveSenderDisplayName(
      event.sender,
      roomMembers,
      profileName,
      this.maxLength,
    );

    const out: OutboundMessage = {
      platform: portal.platform,
      remoteConversationId: portal.remoteConversationId,
      senderDisplayName,
    };

    const mt = msgtype(event);
    if (mt !== undefined && MEDIA_MSGTYPES.has(mt)) {
      const url = event.content.url;
      if (typeof url === "string" && parseMxc(url) !== null) {
        try {
          const bytes = await this.client.downloadMedia(url);
          const mime = sniffMimeType(bytes) ?? "application/octet-stream";
          out.media = [{ mimeType: mime, filename: body(event) ?? "media", data: bytes }];
        } catch {
          // A failed MXC download leaves the media off; text (if any) still sends.
        }
      }
    }

    const text = body(event);
    if (text !== undefined && text.length > 0) out.text = text;

    const replyEventId = inReplyToEventId(event);
    if (replyEventId) {
      const remote = reverseMapReply(this.store, replyEventId);
      if (remote) out.replyToRemoteMessageId = remote;
    }

    if (out.text === undefined && out.media === undefined) return null;
    return out;
  }
}

/// ---------------------------------------------------------------------------
/// Outbound wire codec (JSON-safe binary media).
/// ---------------------------------------------------------------------------

/**
 * An {@link OutboundMessage} whose binary media `data` is base64-encoded, so it
 * survives the durable outbox's `JSON.stringify` -> `JSON.parse` round-trip. A
 * `Uint8Array`/`Buffer` does NOT: `JSON.stringify` turns it into an index-keyed
 * object (`{"0":137,...}`) or `{"type":"Buffer","data":[...]}`, which rehydrates
 * as a plain object with no `byteLength` — breaking the adapter's media gate.
 */
export type OutboundWire = Omit<OutboundMessage, "media"> & {
  media?: Array<Omit<MediaAttachment, "data"> & { data: string }>;
};

/** Base64-encode binary bytes (Node `Buffer` is available in every runtime here). */
function bytesToBase64(data: Uint8Array): string {
  return Buffer.from(data).toString("base64");
}

/**
 * Rehydrate media bytes from the wire form. Tolerates the base64 string produced
 * by {@link encodeOutboundPayload}, a raw `Uint8Array`, a number array, or a
 * serialized Node `Buffer` (`{type:"Buffer",data:[...]}`) for robustness.
 */
function base64ToBytes(value: unknown): Uint8Array {
  if (typeof value === "string") return new Uint8Array(Buffer.from(value, "base64"));
  if (value instanceof Uint8Array) return value;
  if (Array.isArray(value)) return Uint8Array.from(value as number[]);
  if (value && typeof value === "object" && Array.isArray((value as { data?: unknown }).data)) {
    return Uint8Array.from((value as { data: number[] }).data);
  }
  return new Uint8Array(0);
}

/** Encode an {@link OutboundMessage} into its JSON-safe {@link OutboundWire} form. */
export function encodeOutboundPayload(out: OutboundMessage): OutboundWire {
  if (!out.media || out.media.length === 0) return out as unknown as OutboundWire;
  return {
    ...out,
    media: out.media.map((m) => ({ ...m, data: bytesToBase64(m.data) })),
  };
}

/** Decode a drained {@link OutboundWire} payload back into an {@link OutboundMessage}. */
export function decodeOutboundPayload(wire: unknown): OutboundMessage {
  const w = wire as OutboundWire;
  if (!w || !Array.isArray(w.media)) return wire as OutboundMessage;
  return {
    ...w,
    media: w.media.map((m) => ({ ...m, data: base64ToBytes(m.data) })),
  } as OutboundMessage;
}

/// ---------------------------------------------------------------------------
/// Adapter sender (G.2 step 7 drain target).
/// ---------------------------------------------------------------------------

export interface AdapterSenderOptions {
  /** When present, DEDUP-2 marks the remote echo of a successful send. */
  dedup?: Deduper;
  now?: () => number;
}

/**
 * Build the {@link OutboundDispatcher} sender that drains to a `RemoteAdapter`.
 * The outbox hands back the parsed `OutboundMessage`; a successful send with a
 * remote message id is marked as our own echo (DEDUP-2) so the platform's replay
 * of it is swallowed inbound. A thrown adapter error is transient (retriable).
 */
export function createAdapterSender(
  adapter: RemoteAdapter,
  opts: AdapterSenderOptions = {},
): (payload: unknown) => Promise<SendResult> {
  const now = opts.now ?? (() => Date.now());
  return async (raw: unknown): Promise<SendResult> => {
    const out = decodeOutboundPayload(raw);
    try {
      const res = await adapter.send(out);
      if (res.ok && res.remoteMessageId && opts.dedup) {
        opts.dedup.markOutboundEcho(out.platform, res.remoteMessageId, now());
      }
      return res;
    } catch {
      return { ok: false, retriable: true, errorCode: "ADAPTER_THROW" };
    }
  };
}
