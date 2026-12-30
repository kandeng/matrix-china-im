/**
 * Offline test double for the WeCom WS transport.
 *
 * `makeFakeTransport` implements the full `WecomTransport` port in memory: it
 * records connect/disconnect/reply/send/upload/download calls, lets a test push
 * inbound `message`/`event`/`status` notifications through the registered
 * handlers, and returns configurable response frames. This lets the adapter
 * (Batch 5) and outbound sender be exercised end-to-end with zero network access
 * (DESIGN.md Part L verifier).
 */
import type {
  WecomTransport,
  WecomTransportStatus,
} from "../../src/transport.js";
import type { WecomWsFrame, WecomWsNativeMediaType } from "../../src/types.js";

export interface RecordedSend {
  chatId: string;
  body: Record<string, unknown>;
}

export interface RecordedMediaSend {
  chatId: string;
  mediaType: WecomWsNativeMediaType;
  mediaId: string;
}

export interface RecordedUpload {
  type: WecomWsNativeMediaType;
  filename: string;
  byteLength: number;
}

export interface FakeTransport extends WecomTransport {
  /** Push an inbound message-callback frame through the registered handler. */
  pushMessage(frame: WecomWsFrame): void;
  /** Push an inbound event-callback frame through the registered handler. */
  pushEvent(frame: WecomWsFrame): void;
  /** Push a connection-status notification through the registered handler. */
  pushStatus(status: WecomTransportStatus): void;

  connectCalls: number;
  disconnectCalls: number;
  connected: boolean;
  replies: WecomWsFrame[];
  sent: RecordedSend[];
  mediaSent: RecordedMediaSend[];
  uploads: RecordedUpload[];
  downloads: string[];

  /** Queue of frames returned by `reply` (FIFO); falls back to `replyResponse`. */
  replyQueue: WecomWsFrame[];
  replyResponse: WecomWsFrame;
  sendResponse: WecomWsFrame;
  mediaResponse: WecomWsFrame;
  uploadResponse: { media_id?: string; type?: string };
  /** Bytes returned by `downloadFile` (FIFO); falls back to `downloadBuffer`. */
  downloadQueue: Buffer[];
  downloadBuffer: Buffer;
  downloadFilename?: string;
  /** When set, the next operation of any kind throws this error. */
  failWith: Error | null;
}

const OK_FRAME: WecomWsFrame = { errcode: 0, errmsg: "ok" };

/** Build a fake `WecomTransport`. */
export function makeFakeTransport(): FakeTransport {
  let messageHandler: ((frame: WecomWsFrame) => void) | null = null;
  let eventHandler: ((frame: WecomWsFrame) => void) | null = null;
  let statusHandler: ((status: WecomTransportStatus) => void) | null = null;

  const fake: FakeTransport = {
    connectCalls: 0,
    disconnectCalls: 0,
    connected: false,
    replies: [],
    sent: [],
    mediaSent: [],
    uploads: [],
    downloads: [],
    replyQueue: [],
    replyResponse: OK_FRAME,
    sendResponse: OK_FRAME,
    mediaResponse: OK_FRAME,
    uploadResponse: { media_id: "media-1", type: "image" },
    downloadQueue: [],
    downloadBuffer: Buffer.from("raw-bytes"),
    failWith: null,

    connect(): void {
      fake.connectCalls += 1;
      fake.connected = true;
    },
    disconnect(): void {
      fake.disconnectCalls += 1;
      fake.connected = false;
    },
    isConnected(): boolean {
      return fake.connected;
    },
    onMessage(cb): void {
      messageHandler = cb;
    },
    onEvent(cb): void {
      eventHandler = cb;
    },
    onStatus(cb): void {
      statusHandler = cb;
    },
    async reply(frame: WecomWsFrame): Promise<WecomWsFrame> {
      if (fake.failWith) throw fake.failWith;
      fake.replies.push(frame);
      return fake.replyQueue.length > 0
        ? (fake.replyQueue.shift() as WecomWsFrame)
        : fake.replyResponse;
    },
    async sendMessage(
      chatId: string,
      body: Record<string, unknown>,
    ): Promise<WecomWsFrame> {
      if (fake.failWith) throw fake.failWith;
      fake.sent.push({ chatId, body });
      return fake.sendResponse;
    },
    async sendMediaMessage(
      chatId: string,
      mediaType: WecomWsNativeMediaType,
      mediaId: string,
    ): Promise<WecomWsFrame> {
      if (fake.failWith) throw fake.failWith;
      fake.mediaSent.push({ chatId, mediaType, mediaId });
      return fake.mediaResponse;
    },
    async uploadMedia(
      data: Uint8Array,
      opts: { type: WecomWsNativeMediaType; filename: string },
    ): Promise<{ media_id?: string; type?: string }> {
      if (fake.failWith) throw fake.failWith;
      fake.uploads.push({
        type: opts.type,
        filename: opts.filename,
        byteLength: data.byteLength,
      });
      return fake.uploadResponse;
    },
    async downloadFile(
      url: string,
    ): Promise<{ buffer: Buffer; filename?: string }> {
      if (fake.failWith) throw fake.failWith;
      fake.downloads.push(url);
      const buffer =
        fake.downloadQueue.length > 0
          ? (fake.downloadQueue.shift() as Buffer)
          : fake.downloadBuffer;
      return fake.downloadFilename
        ? { buffer, filename: fake.downloadFilename }
        : { buffer };
    },

    pushMessage(frame): void {
      if (messageHandler) messageHandler(frame);
    },
    pushEvent(frame): void {
      if (eventHandler) eventHandler(frame);
    },
    pushStatus(status): void {
      if (statusHandler) statusHandler(status);
    },
  };
  return fake;
}
