/**
 * Hub→portal routing (design02 Part H strict `reply_to_only` + Part U allow-list).
 *
 * Pure + total. Decides where (if anywhere) a **hub-room** message should be
 * forwarded. The MVP is deliberately strict:
 *   - a hub message is routed only when its `m.in_reply_to` resolves to a mirrored
 *     portal event (Part H) — no content guessing, no invisible fallback;
 *   - the sender allow-list is applied on **every** event path (Part U): replies,
 *     edits, reactions, redactions, threads, and bot/system messages alike;
 *   - the relay's own sends are ignored (echo of self);
 *   - media is not routed (MVP text-only, Part S/F);
 *   - an unroutable message is either rejected with a **visible** hub notice or
 *     ignored — it is NEVER silently guessed to a target.
 *
 * The optional `default_target` fallback is disabled by default (config enforces
 * `null`); when an operator explicitly opts in, it must be a configured portal.
 */
import type { Platform } from "@matrix-china-im/core";
import type { HubMapRow } from "./store/relay-store.js";
import type { MatrixEvent, PortalBinding } from "./types.js";
import { extractInReplyToEventId } from "./normalize.js";

/** The hub notice shown when a message cannot be routed (Part H wording). */
export const UNROUTABLE_NOTICE =
  "I couldn't route this message. In the MVP I only forward a hub message when it " +
  "is a reply to a message that was successfully mirrored into the hub — please " +
  "reply to one of those messages.";

/** A resolved routing target. */
export interface RoutedTarget {
  kind: "route";
  portalRoomId: string;
  platform: Platform;
  /** How the target was chosen. */
  via: "reply" | "default_target";
  /** The portal event id the reply maps back to (`null` for a default target). */
  replyToPortalEventId: string | null;
  /** The hub event id being answered (echo-suppression correlation input). */
  hubEventId: string;
  sender: string;
  body: string;
}

/** A visible rejection (caller posts {@link UNROUTABLE_NOTICE} to the hub). */
export interface RejectedRoute {
  kind: "reject";
  hubEventId: string;
  sender: string;
  reason: string;
  notice: string;
}

/** A silent ignore (self-echo, non-text, non-allowed sender, ...). */
export interface IgnoredRoute {
  kind: "ignore";
  hubEventId: string;
  reason: string;
}

export type RouteDecision = RoutedTarget | RejectedRoute | IgnoredRoute;

/** The hub event under consideration. */
export interface RoutingInput {
  hubEvent: MatrixEvent;
  hubRoomId: string;
}

/** Injected config + store lookups. */
export interface RoutingDeps {
  /** The relay bot's own MXID (its sends are ignored as self-echo). */
  botMxid: string;
  /** Allow-list (Part U). Empty list = allow everyone (no restriction configured). */
  allowedHubSenders: string[];
  /** Whether bot/system senders may drive routing (default false). */
  allowBots: boolean;
  /** Optional bot-detection predicate (only enforced when supplied). */
  isSenderBot?: (mxid: string) => boolean;
  /** Optional explicit fallback target (portal room id); `null` = disabled. */
  defaultTarget: string | null;
  /** Reject unroutable messages with a visible notice (else ignore). */
  rejectUnroutable: boolean;
  /** Configured portals (used to validate a default target). */
  portals: PortalBinding[];
  /** Resolve a hub event id → the mirrored portal event it came from. */
  resolveHubEvent: (hubEventId: string) => HubMapRow | null;
}

/**
 * Decide where a hub message routes. Pure + total. The caller MUST log `ignore`
 * and `reject` verdicts (Part S/U — nothing is silently dropped).
 */
export function routeHubEvent(
  input: RoutingInput,
  deps: RoutingDeps,
): RouteDecision {
  const { hubEvent } = input;
  const hubEventId = hubEvent.event_id;

  // Part U: allow-list applies on every path, before any routing logic.
  if (hubEvent.sender === deps.botMxid) {
    return { kind: "ignore", hubEventId, reason: "self_echo" };
  }
  if (
    deps.allowedHubSenders.length > 0 &&
    !deps.allowedHubSenders.includes(hubEvent.sender)
  ) {
    return { kind: "ignore", hubEventId, reason: "sender_not_allowed" };
  }
  if (!deps.allowBots && deps.isSenderBot && deps.isSenderBot(hubEvent.sender)) {
    return { kind: "ignore", hubEventId, reason: "sender_is_bot" };
  }

  if (hubEvent.type !== "m.room.message") {
    return { kind: "ignore", hubEventId, reason: "non_message" };
  }
  const msgtype = hubEvent.content.msgtype;
  if (msgtype !== "m.text") {
    // Media / notices / edits / reactions are not routed in the MVP.
    return { kind: "ignore", hubEventId, reason: "not_text" };
  }

  const rawBody = hubEvent.content.body;
  const body = typeof rawBody === "string" ? rawBody : "";
  if (body.trim() === "") {
    return { kind: "ignore", hubEventId, reason: "empty_body" };
  }

  // Strict reply-to routing (Part H).
  const replyHubEventId = extractInReplyToEventId(hubEvent.content);
  if (replyHubEventId !== null) {
    const mapped = deps.resolveHubEvent(replyHubEventId);
    if (mapped !== null) {
      return {
        kind: "route",
        portalRoomId: mapped.portalRoomId,
        platform: mapped.platform,
        via: "reply",
        replyToPortalEventId: mapped.portalEventId,
        hubEventId,
        sender: hubEvent.sender,
        body,
      };
    }
    // The reply points at a hub event that was never mirrored from a portal
    // (a native hub message, a pre-startup event, a redaction, ...). This is the
    // "missing reference" case (Part H): do NOT guess.
    if (deps.defaultTarget !== null) {
      const fallback = resolveDefaultTarget(deps.defaultTarget, deps.portals);
      if (fallback !== null) {
        return {
          kind: "route",
          portalRoomId: fallback.portalRoomId,
          platform: fallback.platform,
          via: "default_target",
          replyToPortalEventId: null,
          hubEventId,
          sender: hubEvent.sender,
          body,
        };
      }
    }
    if (deps.rejectUnroutable) {
      return {
        kind: "reject",
        hubEventId,
        sender: hubEvent.sender,
        reason: "reply_reference_not_mirrored",
        notice: UNROUTABLE_NOTICE,
      };
    }
    return { kind: "ignore", hubEventId, reason: "reply_reference_not_mirrored" };
  }

  // No reply relation at all.
  if (deps.defaultTarget !== null) {
    const fallback = resolveDefaultTarget(deps.defaultTarget, deps.portals);
    if (fallback !== null) {
      return {
        kind: "route",
        portalRoomId: fallback.portalRoomId,
        platform: fallback.platform,
        via: "default_target",
        replyToPortalEventId: null,
        hubEventId,
        sender: hubEvent.sender,
        body,
      };
    }
  }
  if (deps.rejectUnroutable) {
    return {
      kind: "reject",
      hubEventId,
      sender: hubEvent.sender,
      reason: "no_reply_relation",
      notice: UNROUTABLE_NOTICE,
    };
  }
  return { kind: "ignore", hubEventId, reason: "no_reply_relation" };
}

/** Validate a default target against the configured portals; `null` if invalid. */
function resolveDefaultTarget(
  defaultTarget: string,
  portals: PortalBinding[],
): { portalRoomId: string; platform: Platform } | null {
  const match = portals.find((p) => p.portalRoomId === defaultTarget);
  return match ? { portalRoomId: match.portalRoomId, platform: match.platform } : null;
}
