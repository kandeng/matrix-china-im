/**
 * Inbound media parsing (pure).
 *
 * Ported from openclaw-china `extensions/dingtalk/src/media.ts` (MIT, version
 * 2026.3.9-1) — the *parsing* half only (`parseContent`, `extractDownloadCode`,
 * `extractFileFromMessage`, `parseRichText*`). See /THIRD_PARTY_NOTICES.txt and
 * /vendor/UPSTREAM.md.
 *
 * Everything here is side-effect free: it turns a raw DingTalk payload into
 * media *descriptors* (a `downloadCode` plus type/metadata). The I/O step that
 * exchanges a downloadCode for bytes lives in the adapter (Batch 4) behind an
 * injectable downloader, and the size/mime gating + failure notices are core's
 * job (AMSS MEDIA-*). Keeping parse separate from fetch makes the whole inbound
 * path unit-testable offline against recorded fixtures.
 */
import type { DingtalkRawMessage, RichTextElement } from "./types.js";

/** DingTalk media message types we can extract. */
export type MediaMsgType = "picture" | "video" | "audio" | "file";

/**
 * A single inbound media item, described but NOT yet downloaded.
 */
export interface InboundMediaDescriptor {
  /** Code exchanged with DingTalk's download API for the bytes. */
  downloadCode: string;
  msgType: MediaMsgType;
  /** Original file name (file type). */
  fileName?: string;
  /** File size in bytes (file type, when provided). */
  fileSize?: number;
  /** Duration (audio/video), in the unit DingTalk supplies. */
  duration?: number;
  /** Speech-recognition text (audio). */
  recognition?: string;
}

/** Result of parsing a richText message. */
export interface RichTextParseResult {
  /** Text runs, to be joined with newlines. */
  textParts: string[];
  /** Download codes for inline pictures, in source order. */
  imageCodes: string[];
  /** Mentioned user ids. */
  mentions: string[];
  /** Ordered normalized elements. */
  elements: RichTextElement[];
}

/** The subset of media-content fields we read (content may be an object or JSON string). */
interface MediaContent {
  downloadCode?: string;
  pictureDownloadCode?: string;
  videoDownloadCode?: string;
  duration?: number;
  recognition?: string;
  fileName?: string;
  fileSize?: number;
}

/** A loosely-typed richText element as it actually arrives off the wire. */
interface LooseRichTextElement {
  type?: unknown;
  text?: unknown;
  downloadCode?: unknown;
  pictureDownloadCode?: unknown;
  userId?: unknown;
}

/** Parse a `content` field that may be a JSON string or an object. */
function parseContent(content: unknown): MediaContent | null {
  if (!content) return null;
  if (typeof content === "string") {
    try {
      const parsed = JSON.parse(content);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as MediaContent;
      }
      return null;
    } catch {
      return null;
    }
  }
  if (typeof content === "object" && !Array.isArray(content)) {
    return content as MediaContent;
  }
  return null;
}

/** Resolve the download code, honouring the picture/video fallback fields. */
function extractDownloadCode(
  content: MediaContent,
  msgType: MediaMsgType,
): string | null {
  if (content.downloadCode) return content.downloadCode;
  if (msgType === "picture" && content.pictureDownloadCode) {
    return content.pictureDownloadCode;
  }
  if (msgType === "video" && content.videoDownloadCode) {
    return content.videoDownloadCode;
  }
  return null;
}

const SUPPORTED_TYPES: readonly MediaMsgType[] = [
  "picture",
  "video",
  "audio",
  "file",
];

/**
 * Extract a single media descriptor from a picture/video/audio/file message.
 * Returns null when the message is not a supported media type or lacks a code.
 */
export function extractFileFromMessage(
  data: unknown,
): InboundMediaDescriptor | null {
  if (!data || typeof data !== "object") return null;
  const msg = data as Record<string, unknown>;
  const msgtype = msg.msgtype;
  if (typeof msgtype !== "string") return null;
  if (!SUPPORTED_TYPES.includes(msgtype as MediaMsgType)) return null;

  const msgType = msgtype as MediaMsgType;
  const content = parseContent(msg.content);
  if (!content) return null;

  const downloadCode = extractDownloadCode(content, msgType);
  if (!downloadCode) return null;

  const result: InboundMediaDescriptor = { downloadCode, msgType };
  switch (msgType) {
    case "picture":
      break;
    case "video":
      if (typeof content.duration === "number") result.duration = content.duration;
      break;
    case "audio":
      if (typeof content.duration === "number") result.duration = content.duration;
      if (typeof content.recognition === "string") result.recognition = content.recognition;
      break;
    case "file":
      if (typeof content.fileName === "string") result.fileName = content.fileName;
      if (typeof content.fileSize === "number") result.fileSize = content.fileSize;
      break;
  }
  return result;
}

/** Parse a `richText` field that may be a JSON string or an array. */
function parseRichText(richText: unknown): LooseRichTextElement[] | null {
  if (!richText) return null;
  if (typeof richText === "string") {
    try {
      const parsed = JSON.parse(richText);
      return Array.isArray(parsed) ? (parsed as LooseRichTextElement[]) : null;
    } catch {
      return null;
    }
  }
  if (Array.isArray(richText)) return richText as LooseRichTextElement[];
  return null;
}

/** Parse a richText message `content` field (JSON string or object). */
function parseRichTextContent(content: unknown): Record<string, unknown> | null {
  if (!content) return null;
  if (typeof content === "string") {
    try {
      const parsed = JSON.parse(content);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
      return null;
    } catch {
      return null;
    }
  }
  if (typeof content === "object" && !Array.isArray(content)) {
    return content as Record<string, unknown>;
  }
  return null;
}

/**
 * Parse a richText message into its text runs, inline image codes, mentions, and
 * an ordered element list. Returns null when not a richText message or empty.
 */
export function parseRichTextMessage(data: unknown): RichTextParseResult | null {
  if (!data || typeof data !== "object") return null;
  const msg = data as Record<string, unknown>;
  if (msg.msgtype !== "richText") return null;

  const contentObj = parseRichTextContent(msg.content);
  if (!contentObj) return null;

  const elements = parseRichText(contentObj.richText);
  if (!elements || elements.length === 0) return null;

  const textParts: string[] = [];
  const imageCodes: string[] = [];
  const mentions: string[] = [];
  const ordered: RichTextElement[] = [];

  for (const el of elements) {
    if (!el || typeof el !== "object") continue;
    const hasText = typeof el.text === "string";

    // Some DingTalk richText elements omit "type" for text nodes.
    if (el.type === undefined && hasText) {
      textParts.push(el.text as string);
      ordered.push({ type: "text", text: el.text as string });
      continue;
    }

    switch (el.type) {
      case "text":
        if (hasText) {
          textParts.push(el.text as string);
          ordered.push({ type: "text", text: el.text as string });
        }
        break;
      case "picture": {
        const code =
          typeof el.downloadCode === "string" && el.downloadCode
            ? el.downloadCode
            : typeof el.pictureDownloadCode === "string"
              ? el.pictureDownloadCode
              : "";
        if (code) {
          imageCodes.push(code);
          ordered.push({ type: "picture", downloadCode: code });
        }
        break;
      }
      case "at":
        if (typeof el.userId === "string" && el.userId) {
          mentions.push(el.userId);
          ordered.push({ type: "at", userId: el.userId });
        }
        break;
    }
  }

  return { textParts, imageCodes, mentions, elements: ordered };
}

/**
 * Resolve the speech-recognition text of an audio message, if any.
 */
export function resolveAudioRecognition(
  raw: DingtalkRawMessage,
): string | undefined {
  if (raw.msgtype !== "audio") return undefined;
  const content = parseContent(raw.content);
  if (!content) return undefined;
  if (typeof content.recognition !== "string") return undefined;
  const trimmed = content.recognition.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Describe every inbound media item of a message, in source order, WITHOUT
 * downloading. richText yields one descriptor per inline picture; other media
 * messages yield a single descriptor; text yields none.
 */
export function describeInboundMedia(
  raw: DingtalkRawMessage,
): InboundMediaDescriptor[] {
  if (raw.msgtype === "richText") {
    const parsed = parseRichTextMessage(raw);
    if (!parsed) return [];
    return parsed.imageCodes.map((downloadCode) => ({
      downloadCode,
      msgType: "picture" as const,
    }));
  }
  const single = extractFileFromMessage(raw);
  return single ? [single] : [];
}
