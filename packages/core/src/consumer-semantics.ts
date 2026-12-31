/**
 * Consumer-facing AMSS reference semantics (DESIGN.md Part J / G.6, AMSS
 * `BACKFILL-*` / `NOTICE-*` / `PORTAL-STATE-*`, M7).
 *
 * This module is the **single source of truth** for how a downstream consumer
 * (DSH-Movie) MUST treat the events a bridge portal emits. It is pure, so the
 * very same golden vectors (`test/fixtures/{backfill,notice,portal-state}`) are
 * asserted three ways and stay behaviourally identical:
 *   1. the TS core conformance suite (this module),
 *   2. the Rust `wechat-bridge` conformance suite (Batch C mirror), and
 *   3. the real consumer contract-test in `dsh_movie` (Batch F, G.6 #6 two-sided).
 *
 * Two concerns:
 *  - the **BACKFILL-1 marker** (`im.matrix_china.backfill: true`) + a tagging
 *    helper. The marker plumbing lives here; the default-off `backfill_on_create`
 *    *producer* (the emit path that would stamp historical events) is **DEFERRED**
 *    per the M7 plan — only the marker + the consumer-side decision are built now.
 *  - the **relay decision** ({@link decideRelay}) and the **portal-state hint**
 *    interpretation ({@link interpretPortalState}): the loop-prevention +
 *    freshness-gate + neutrality rules a consumer applies to a portal event.
 */

/// ---------------------------------------------------------------------------
/// Markers / event types.
/// ---------------------------------------------------------------------------

/** BACKFILL-1: the content marker stamping a historical (backfilled) event. */
export const BACKFILL_MARKER = "im.matrix_china.backfill";

/** PORTAL-STATE-1: the best-effort portal hint state event type (`state_key` ""). */
export const PORTAL_STATE_EVENT_TYPE = "im.matrix_china.portal";

/** The msgtypes a consumer relays (m.text + the media envelope; NOTICE-2 excludes m.notice). */
export const RELAYABLE_MSGTYPES: readonly string[] = [
  "m.text",
  "m.image",
  "m.video",
  "m.audio",
  "m.file",
];

/// ---------------------------------------------------------------------------
/// BACKFILL-1 marker tagging helpers (producer plumbing; emit path DEFERRED).
/// ---------------------------------------------------------------------------

/**
 * BACKFILL-1: stamp an event content as a backfill (historical, never-a-turn)
 * event. Returns a NEW object (never mutates). Pure tagging helper for the
 * (deferred) `backfill_on_create` producer; kept here so the marker shape is
 * defined in exactly one place and asserted by the shared fixtures.
 */
export function markBackfill(
  content: Record<string, unknown>,
): Record<string, unknown> {
  return { ...content, [BACKFILL_MARKER]: true };
}

/** True when an event content carries the BACKFILL-1 marker set truthy. */
export function isBackfill(content: Record<string, unknown> | undefined): boolean {
  return content?.[BACKFILL_MARKER] === true;
}

/// ---------------------------------------------------------------------------
/// The consumer relay decision (BACKFILL-1/2/4, NOTICE-2/3).
/// ---------------------------------------------------------------------------

/** A consumer-facing Matrix timeline event (the slice the relay decision needs). */
export interface ConsumerEvent {
  /** Event type (`m.room.message`, `m.room.member`, `im.matrix_china.portal`, ...). */
  type: string;
  /** Event content (msgtype, body, the BACKFILL-1 marker, ...). */
  content: Record<string, unknown>;
  /** Historical `origin_server_ts` (BACKFILL-3/4 freshness gate); may be absent. */
  origin_server_ts?: number;
}

/** Context the freshness gate (BACKFILL-4) needs: when the bot joined the room. */
export interface RelayContext {
  /**
   * The `origin_server_ts` of the consumer bot's own join into the room. When
   * set, an event predating it is stale (BACKFILL-4 stripped-marker fallback).
   * `undefined` = join time unknown → the freshness gate is not applied.
   */
  botJoinedAt?: number;
}

/** Why a consumer relayed or ignored an event (the shared decision vocabulary). */
export type RelayDecision =
  | "relay"
  | "ignore_non_message"
  | "ignore_backfill"
  | "ignore_notice"
  | "ignore_msgtype"
  | "ignore_stale"
  | "ignore_empty";

/**
 * The AMSS consumer relay decision for one portal event. Order is normative:
 *  1. non-`m.room.message` → never a turn;
 *  2. **BACKFILL-1/2**: the backfill marker → delivered-but-never-a-turn;
 *  3. **NOTICE-2/3**: `m.notice` → ignored (loop prevention);
 *  4. a msgtype outside {@link RELAYABLE_MSGTYPES} → ignored;
 *  5. **BACKFILL-4**: the freshness gate — an event predating the bot's join is
 *     stale (the stripped-marker fallback; also catches a marker-less replay);
 *  6. an `m.text` with an empty body → ignored (media may carry an empty caption);
 *  7. otherwise → relay.
 *
 * Pure and total: no I/O, no clock — the caller supplies `origin_server_ts` and
 * the bot-join context, so the same vectors run in TS, Rust, and the consumer.
 */
export function decideRelay(
  event: ConsumerEvent,
  context: RelayContext = {},
): RelayDecision {
  if (event.type !== "m.room.message") return "ignore_non_message";

  if (isBackfill(event.content)) return "ignore_backfill";

  const msgtype = event.content.msgtype;
  if (msgtype === "m.notice") return "ignore_notice";
  if (typeof msgtype !== "string" || !RELAYABLE_MSGTYPES.includes(msgtype)) {
    return "ignore_msgtype";
  }

  // BACKFILL-4 freshness gate (only when the bot-join time is known).
  const ts = event.origin_server_ts;
  if (
    context.botJoinedAt !== undefined &&
    typeof ts === "number" &&
    ts < context.botJoinedAt
  ) {
    return "ignore_stale";
  }

  // A text turn needs a non-empty body; media is relayed even with no caption.
  if (msgtype === "m.text") {
    const body = event.content.body;
    if (typeof body !== "string" || body.trim() === "") return "ignore_empty";
  }

  return "relay";
}

/// ---------------------------------------------------------------------------
/// The portal-state hint interpretation (PORTAL-STATE-1/2/3/4).
/// ---------------------------------------------------------------------------

/**
 * The consumer's normalized view of an `im.matrix_china.portal` hint. It is
 * **never** routing truth (PORTAL-STATE-1): `authoritative` is always `false`,
 * and every field degrades to `null` when absent, `null`, or malformed/tampered
 * (PORTAL-STATE-3 neutrality default + PORTAL-STATE-4 tamper degrade-safe).
 */
export interface PortalHint {
  /** PORTAL-STATE-2: `null` under `neutral_room_names` (opacity mode). */
  platform: string | null;
  remoteConversationId: string | null;
  isGroup: boolean | null;
  /** PORTAL-STATE-1: a hint, not routing truth — always `false`. */
  authoritative: false;
}

/** The all-null neutrality default (PORTAL-STATE-3: absent / `null` content). */
export const NEUTRAL_PORTAL_HINT: PortalHint = {
  platform: null,
  remoteConversationId: null,
  isGroup: null,
  authoritative: false,
};

/**
 * Interpret a portal-state event's content as a best-effort hint. Pure + total:
 * a non-object, `null`, or tampered/malformed content (PORTAL-STATE-4) yields the
 * neutral default rather than throwing or trusting bad values; well-typed fields
 * are read, everything else stays `null`. The result is NEVER authoritative
 * (PORTAL-STATE-1) — routing truth is the store bijection (ID-4), not this hint.
 */
export function interpretPortalState(content: unknown): PortalHint {
  if (typeof content !== "object" || content === null) return NEUTRAL_PORTAL_HINT;
  const c = content as Record<string, unknown>;
  const platform = typeof c.platform === "string" ? c.platform : null;
  const remoteConversationId =
    typeof c.remote_conversation_id === "string" ? c.remote_conversation_id : null;
  const isGroup = typeof c.is_group === "boolean" ? c.is_group : null;
  return { platform, remoteConversationId, isGroup, authoritative: false };
}
