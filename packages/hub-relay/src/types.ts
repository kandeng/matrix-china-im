/**
 * Hub Relay domain types (design02).
 *
 * These are the relay's own wire/domain contracts. They deliberately do NOT reuse
 * the bridges' `RemoteAdapter`/`InboundMessage` shapes: the relay is a Matrix
 * Client-Server bot, not an application service, so it works directly on Matrix
 * timeline events and routes between rooms (design02 Part B/C).
 */
import type { Platform } from "@matrix-china-im/core";

/**
 * A Matrix event as delivered by `/sync` (the slice the relay needs). Field names
 * mirror the Client-Server API wire format on purpose so `/sync` JSON can be cast
 * to it with minimal massaging.
 */
export interface MatrixEvent {
  /** Event type (`m.room.message`, `m.room.member`, `im.matrix_china.portal`, ...). */
  type: string;
  /** Unique event id (`$...`). The relay's primary inbound dedup key. */
  event_id: string;
  /** Sender MXID (`@...`). */
  sender: string;
  /** ms since epoch UTC. */
  origin_server_ts: number;
  /** Event content (msgtype, body, m.relates_to, the BACKFILL-1 marker, ...). */
  content: Record<string, unknown>;
  /** Present only on state events. */
  state_key?: string;
  /** Room the event belongs to (filled in by the sync loop). */
  room_id?: string;
}

/** Relay operating mode (design02 Part H config `mode`). */
export type RelayMode = "bidirectional" | "reply_only" | "read_only";

/**
 * Routing mode (design02 Part H). The MVP is **strict**: `reply_to_only` — a hub
 * message is routed only when its `m.in_reply_to` resolves to a mirrored portal
 * event. No content guessing, no invisible fallback.
 */
export type RoutingMode = "reply_to_only";

/**
 * Outbound delivery-state machine (design02 Part I). In the MVP the relay may only
 * assert up to `posted_to_portal`; `delivered_to_im` is NOT claimable (Part L).
 */
export type OutboundState =
  | "queued"
  | "posted_to_portal"
  | "accepted_by_bridge"
  | "delivered_to_im"
  | "failed_retriable"
  | "failed_terminal"
  | "dead_letter"
  | "echo_suppressed";

/** A configured portal binding (design02 Part H `portals[]`). */
export interface PortalBinding {
  /** The portal room id (`!...`) owned by one bridge. */
  portalRoomId: string;
  /** The platform that bridge mirrors. */
  platform: Platform;
  /** The hub room this portal is merged into. */
  hubRoomId: string;
  /**
   * Optional remote-conversation id used to cross-check the portal hint state
   * event at startup (design02 Part T fail-closed adoption).
   */
  remoteConversationId?: string;
}

/** Attribution template tokens: `{platform}`, `{name}`. */
export const DEFAULT_ATTRIBUTION_FORMAT = "{platform} / {name}";

/** The relay's identity constants (mirrors the bridges' `ADAPTER` shape). */
export const RELAY = {
  component: "hub-relay",
  /** PID-file bridge name under `$XDG_RUNTIME_DIR/matrix-china/<name>.pid`. */
  pidName: "hub-relay",
  /** Hub state event type the relay stamps on its hub room (design02 Part T). */
  hubStateEventType: "im.matrix_china.hub",
} as const;
