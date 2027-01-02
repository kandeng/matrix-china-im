/**
 * F.3 media-failure & partial-send policy (design.md F.3, acceptance #11). Pure
 * resolution: a media failure NEVER silently drops the whole message — the text
 * part survives and each failed attachment becomes an `m.notice` placeholder
 * carrying `im.matrix_china.media_error{code}` (NOTICE-1, so DSH-Movie ignores
 * it). Thumbnail failure is skip-only (MEDIA-7) — a degradation, not a failure.
 */
import {
  buildMediaFailureNotice,
  type MediaFailureCode,
  type MediaFailureNotice,
  type MediaFailureNoticeOptions,
} from "./media.js";

export type MediaDirection = "inbound" | "outbound";

export interface AttachmentInjection {
  filename: string;
  /** Absent/null = the attachment succeeds (its media event is emitted elsewhere). */
  failure?: MediaFailureCode | null;
  /** MEDIA-7 skip-only degradation — never a placeholder, never a drop. */
  thumbnailFailed?: boolean;
  remoteMessageId?: string;
  sizeBytes?: number;
  limitBytes?: number;
}

export interface MediaFailureConfig {
  /** F.3 `media_all_or_nothing` (default off = per-attachment independence). */
  mediaAllOrNothing?: boolean;
  /** F.3 `media_passthrough_on_transcode_failure` (default off). */
  passthroughOnTranscodeFailure?: boolean;
}

export interface MediaFailureInput {
  direction: MediaDirection;
  /** Text/context part — always survives (may be absent). */
  text?: string;
  attachments: AttachmentInjection[];
  config?: MediaFailureConfig;
}

export type ResolvedEvent =
  | { kind: "text"; content: { msgtype: "m.text"; body: string } }
  | { kind: "notice"; content: MediaFailureNotice }
  | { kind: "passthrough"; content: { msgtype: "m.file"; body: string } };

export interface MediaFailureResult {
  events: ResolvedEvent[];
  /** F.3 media-failure metric (M6). */
  mediaFailures: number;
  /** MEDIA-7 thumbnail_failures metric (a subset of M6, NOT a media failure). */
  thumbnailFailures: number;
}

/**
 * Resolve a message's media failures into the events to emit (F.3). Order:
 * the surviving text part first, then one placeholder per failed attachment in
 * source order (per-attachment independence), unless `media_all_or_nothing`
 * short-circuits to a single placeholder.
 */
export function resolveMediaFailure(input: MediaFailureInput): MediaFailureResult {
  const cfg = input.config ?? {};
  const allOrNothing = cfg.mediaAllOrNothing === true;
  const passthrough = cfg.passthroughOnTranscodeFailure === true;
  const events: ResolvedEvent[] = [];
  let mediaFailures = 0;
  let thumbnailFailures = 0;

  // F.3 governing rule: text/context always survives.
  if (input.text !== undefined && input.text.length > 0) {
    events.push({ kind: "text", content: { msgtype: "m.text", body: input.text } });
  }

  let shortCircuit = false;
  for (const att of input.attachments) {
    // MEDIA-7: thumbnail failure is skip-only — count it, never a placeholder.
    if (att.thumbnailFailed === true) thumbnailFailures++;

    const code = att.failure ?? null;
    if (code === null) continue; // success: media event emitted by the caller

    if (allOrNothing && shortCircuit) continue; // one placeholder for the whole message

    // F.3 passthrough: a transcode failure may attach the raw bytes as m.file.
    if (passthrough && code === "transcode_failed") {
      events.push({ kind: "passthrough", content: { msgtype: "m.file", body: att.filename } });
      if (allOrNothing) shortCircuit = true;
      continue;
    }

    const opts: MediaFailureNoticeOptions = { filename: att.filename };
    if (att.remoteMessageId !== undefined) opts.remoteMessageId = att.remoteMessageId;
    if (att.sizeBytes !== undefined) opts.sizeBytes = att.sizeBytes;
    if (att.limitBytes !== undefined) opts.limitBytes = att.limitBytes;

    mediaFailures++;
    events.push({ kind: "notice", content: buildMediaFailureNotice(code, opts) });
    if (allOrNothing) shortCircuit = true;
  }

  return { events, mediaFailures, thumbnailFailures };
}
