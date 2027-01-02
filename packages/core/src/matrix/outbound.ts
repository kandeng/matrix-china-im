/**
 * Outbound dispatch facade (design.md G.2 step 7, AMSS ERR-2/ERR-3).
 *
 * The retry/backoff/circuit-breaker engine already lives in `outbox.ts` (the
 * per-conversation FIFO {@link Outbox}). This module wires that engine onto the
 * {@link MatrixClient} send path: it defines the Matrix send payload, classifies a
 * thrown {@link MatrixError} into a {@link SendResult} (retriable vs terminal), and
 * exposes an {@link OutboundDispatcher} that enqueues payloads and drains them
 * through the outbox with the injected clock/RNG (deterministic, offline-testable).
 */
import type { Platform, SendResult } from "../types.js";
import type { MappingStore } from "../store.js";
import type { BridgeMetrics } from "../metrics.js";
import { Outbox, DEFAULT_OUTBOX_CONFIG, type OutboxConfig } from "../outbox.js";
import { MatrixError, type MatrixClient } from "./client.js";

/**
 * The unit of outbound work stored in the outbox: one Matrix event send. When
 * `stateKey` is present it is dispatched as a state event, else a timeline event.
 */
export interface MatrixSendPayload {
  roomId: string;
  /** The ghost (or AS bot) the event is sent as. */
  sender: string;
  eventType: string;
  content: Record<string, unknown>;
  stateKey?: string;
}

/**
 * Classify a thrown error into a {@link SendResult}. Mirrors the Rust retry rule:
 * a 429 (rate limit) or 5xx (server) or a transport-level failure is retriable;
 * any other 4xx (auth/forbidden/not-found/bad request) is terminal.
 */
export function errorToSendResult(err: unknown): SendResult {
  if (err instanceof MatrixError) {
    if (err.kind === "http") {
      const status = err.status ?? 0;
      const retriable = status === 429 || status >= 500;
      return { ok: false, retriable, errorCode: `M_HTTP_${status}` };
    }
    if (err.kind === "not_found") {
      return { ok: false, retriable: false, errorCode: "M_NOT_FOUND" };
    }
    // media/other: treat as transient (network/transport) → retriable.
    return { ok: false, retriable: true, errorCode: err.kind === "media" ? "M_MEDIA" : "M_TRANSIENT" };
  }
  return { ok: false, retriable: true, errorCode: "M_UNKNOWN" };
}

/**
 * Build the {@link Outbox} `sender` callback that executes a
 * {@link MatrixSendPayload} against a {@link MatrixClient}, mapping success and
 * failure onto a {@link SendResult}.
 */
export function createMatrixSender(
  client: MatrixClient,
): (payload: unknown) => Promise<SendResult> {
  return async (raw: unknown): Promise<SendResult> => {
    const p = raw as MatrixSendPayload;
    try {
      const eventId =
        p.stateKey !== undefined
          ? await client.sendStateEvent(p.roomId, p.sender, p.eventType, p.stateKey, p.content)
          : await client.sendEvent(p.roomId, p.sender, p.eventType, p.content);
      return { ok: true, retriable: false, remoteMessageId: eventId };
    } catch (err) {
      return errorToSendResult(err);
    }
  };
}

/**
 * The outbound dispatcher: a {@link Outbox} pre-wired with a sender callback.
 * Enqueue per conversation; drain applies FIFO ordering, exponential backoff
 * (ERR-2) and the per-conversation circuit breaker (ERR-3). The sender is injected
 * so the same engine drives both the canonical G.2 step-7 path (Matrix → remote
 * platform via `RemoteAdapter.send`) and any Matrix-emit retry path.
 */
export class OutboundDispatcher {
  private readonly outbox: Outbox;

  constructor(
    store: MappingStore,
    private readonly sender: (payload: unknown) => Promise<SendResult>,
    cfg: OutboxConfig = DEFAULT_OUTBOX_CONFIG,
    now: () => number = () => Date.now(),
    rng: () => number = Math.random,
    metrics?: BridgeMetrics,
  ) {
    this.outbox = new Outbox(store, cfg, now, rng, metrics);
  }

  /** Enqueue one payload for a conversation; returns the outbox row id. */
  enqueue(platform: Platform, remoteConversationId: string, payload: unknown): number {
    return this.outbox.enqueue(platform, remoteConversationId, JSON.stringify(payload));
  }

  /** Drain all due rows FIFO with retry/backoff/breaker. */
  drain(): Promise<void> {
    return this.outbox.drain(this.sender);
  }
}
