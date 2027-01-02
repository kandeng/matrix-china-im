/**
 * AMSS QUOTE-* : m.relates_to construction, reverse-map, and the unmapped-reference
 * text fallback (design.md G.1 step 6).
 */
import type { MappingStore } from "./store.js";

export interface InReplyTo {
  "m.in_reply_to": { event_id: string };
}

/** QUOTE-1: build the relation when the reference resolves; else null (QUOTE-2). */
export function buildInReplyTo(matrixEventId: string | null): InReplyTo | null {
  return matrixEventId ? { "m.in_reply_to": { event_id: matrixEventId } } : null;
}

/** QUOTE-3: outbound reverse-map a Matrix event id to the remote message id. */
export function reverseMapReply(store: MappingStore, matrixEventId: string): string | null {
  const r = store.getRemoteMessageId(matrixEventId);
  return r ? r.remoteMessageId : null;
}

/**
 * QUOTE-2: inline attribution used when the referenced message was never mirrored
 * (no event_mapping row). Never a broken m.relates_to; never retroactively create a ghost.
 */
export function quoteFallbackLine(senderDisplayName: string | null, quotedText: string | null): string {
  if (senderDisplayName && quotedText) return `> [${senderDisplayName}]: ${quotedText}`;
  return "> (replying to an unmirrored message)";
}
