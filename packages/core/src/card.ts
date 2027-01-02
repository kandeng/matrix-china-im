/**
 * CARD-* DingTalk card / richText normalization (design.md G.5). Pure logic:
 * a richText/card normalizes to a standard `m.text` (CARD-1: + an HTML
 * `formatted_body`, HTML-escaped per SANITIZE-5) plus zero-or-more `m.image`
 * parts in source order; an optional custom event is ADDITIVE-only (CARD-2, never
 * instead of the text); with `dingtalk_render_cards` off it degrades to plain
 * text, never a drop (CARD-3).
 */
import { sanitizeRemoteString } from "./sanitize.js";

export interface RichTextPart {
  type: "text";
  text: string;
}
export interface RichPicturePart {
  type: "picture";
  /** Platform media handle (DingTalk `downloadCode`). */
  downloadCode: string;
  /** Populated after the picture is uploaded to Matrix (MXC). */
  mxc?: string;
  filename?: string;
}
export type RichPart = RichTextPart | RichPicturePart;

export interface CardInput {
  title?: string;
  parts: RichPart[];
}

export interface CardConfig {
  /** `dingtalk_render_cards`: CARD-1 (on) vs CARD-3 plain-text (off). */
  renderCards: boolean;
  /** CARD-2 additive custom event (default off). */
  emitCustomEvent?: boolean;
}

export interface CardTextEvent {
  msgtype: "m.text";
  body: string;
  format?: "org.matrix.custom.html";
  formatted_body?: string;
}
export interface CardImageEvent {
  msgtype: "m.image";
  body: string;
  url: string;
}
export interface CardCustomContent {
  title: string;
  truncated: boolean;
}
export interface CardCustomEvent {
  type: "im.matrix_china.card";
  content: CardCustomContent;
}

export type CardEvent =
  | { kind: "text"; content: CardTextEvent }
  | { kind: "image"; content: CardImageEvent }
  | { kind: "custom"; content: CardCustomEvent };

export interface CardNormalization {
  events: CardEvent[];
}

const BODY_MAX = 4096;

function plain(s: string): string {
  return sanitizeRemoteString(s, {
    maxLength: BODY_MAX,
    guardPrefix: false,
    htmlEscape: false,
    emptyFallback: "",
  });
}

function html(s: string): string {
  return sanitizeRemoteString(s, {
    maxLength: BODY_MAX,
    guardPrefix: false,
    htmlEscape: true, // SANITIZE-5
    emptyFallback: "",
  });
}

function textLines(input: CardInput): string[] {
  const lines: string[] = [];
  const title = plain(input.title ?? "");
  if (title.length > 0) lines.push(title);
  for (const p of input.parts) {
    if (p.type !== "text") continue;
    const t = plain(p.text);
    if (t.length > 0) lines.push(t);
  }
  return lines;
}

function htmlLines(input: CardInput): string[] {
  const lines: string[] = [];
  const title = html(input.title ?? "");
  if (title.length > 0) lines.push(title);
  for (const p of input.parts) {
    if (p.type !== "text") continue;
    const t = html(p.text);
    if (t.length > 0) lines.push(t);
  }
  return lines;
}

/** Build the aggregated `m.text` event (CARD-1 HTML vs CARD-3 plain). */
export function buildCardTextEvent(
  input: CardInput,
  cfg: CardConfig,
): CardTextEvent | null {
  const lines = textLines(input);
  if (lines.length === 0) return null; // image-only card: no empty text event
  const body = lines.join("\n");
  if (cfg.renderCards) {
    return {
      msgtype: "m.text",
      body,
      format: "org.matrix.custom.html",
      formatted_body: htmlLines(input).join("<br>"),
    };
  }
  return { msgtype: "m.text", body }; // CARD-3: plain text, never a drop
}

/**
 * Normalize a richText/card into Matrix events: one `m.text` (if any text) then
 * one `m.image` per picture in source order, then the additive custom event.
 */
export function normalizeRichText(input: CardInput, cfg: CardConfig): CardNormalization {
  const events: CardEvent[] = [];

  const text = buildCardTextEvent(input, cfg);
  if (text) events.push({ kind: "text", content: text });

  for (const p of input.parts) {
    if (p.type !== "picture") continue;
    events.push({
      kind: "image",
      content: {
        msgtype: "m.image",
        body: p.filename ?? p.downloadCode,
        url: p.mxc ?? "",
      },
    });
  }

  if (cfg.emitCustomEvent === true) {
    // CARD-2: additive-only; consumers MUST ignore unknown custom events.
    events.push({
      kind: "custom",
      content: {
        type: "im.matrix_china.card",
        content: { title: plain(input.title ?? ""), truncated: false },
      },
    });
  }

  return { events };
}
