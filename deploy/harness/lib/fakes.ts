/**
 * Inline offline transport doubles for the M5 live smoke.
 *
 * These deliberately DO NOT import the packages' `test/helpers/*` (cross-package
 * `.ts` test files are not built to `dist/`). Instead they re-declare the minimal
 * `WecomTransport` / `DingtalkTransport` shapes in memory, with capture arrays and
 * programmable failure injection, so the live smoke can:
 *   - push SYNTHETIC inbound frames (proving remote -> Matrix), and
 *   - capture outbound sends (proving Matrix -> remote), including injected
 *     transient failures to exercise retry/backoff/circuit-breaker.
 *
 * Loosely typed (`any`) and run via Node TS type-stripping — never compiled.
 */

/** A real PNG signature (the 8 magic bytes core's sniffMimeType checks) + filler. */
export const PNG_BYTES: Uint8Array = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49,
  0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06,
  0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
]);

const OK_FRAME = { errcode: 0, errmsg: "ok" };

/// ---------------------------------------------------------------------------
//> WeCom WS transport fake.
/// ---------------------------------------------------------------------------

export interface WecomFake {
  // capture
  sent: Array<{ chatId: string; body: any }>;
  mediaSent: Array<{ chatId: string; mediaType: string; mediaId: string }>;
  uploads: Array<{ type: string; filename: string; byteLength: number }>;
  downloads: string[];
  connectCalls: number;
  connected: boolean;
  // programmable responses / failure injection
  sendResponse: any;
  mediaResponse: any;
  uploadResponse: any;
  downloadBuffer: Buffer;
  failWith: Error | null;
  // inbound injection
  pushMessage(frame: any): void;
  pushEvent(frame: any): void;
  pushStatus(status: any): void;
  // transport port
  connect(): void;
  disconnect(): void;
  isConnected(): boolean;
  onMessage(cb: (frame: any) => void): void;
  onEvent(cb: (frame: any) => void): void;
  onStatus(cb: (status: any) => void): void;
  reply(frame: any): Promise<any>;
  sendMessage(chatId: string, body: any): Promise<any>;
  sendMediaMessage(chatId: string, mediaType: string, mediaId: string): Promise<any>;
  uploadMedia(data: Uint8Array, opts: { type: string; filename: string }): Promise<any>;
  downloadFile(url: string): Promise<{ buffer: Buffer; filename?: string }>;
}

export function makeWecomFake(): WecomFake {
  let messageHandler: ((frame: any) => void) | null = null;
  let eventHandler: ((frame: any) => void) | null = null;
  let statusHandler: ((status: any) => void) | null = null;

  const fake: WecomFake = {
    sent: [],
    mediaSent: [],
    uploads: [],
    downloads: [],
    connectCalls: 0,
    connected: false,
    sendResponse: OK_FRAME,
    mediaResponse: OK_FRAME,
    uploadResponse: { media_id: "media-1", type: "image" },
    downloadBuffer: Buffer.from("raw-bytes"),
    failWith: null,

    connect(): void {
      fake.connectCalls += 1;
      fake.connected = true;
    },
    disconnect(): void {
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
    async reply(frame: any): Promise<any> {
      if (fake.failWith) throw fake.failWith;
      return OK_FRAME;
    },
    async sendMessage(chatId: string, body: any): Promise<any> {
      if (fake.failWith) throw fake.failWith;
      fake.sent.push({ chatId, body });
      return fake.sendResponse;
    },
    async sendMediaMessage(chatId: string, mediaType: string, mediaId: string): Promise<any> {
      if (fake.failWith) throw fake.failWith;
      fake.mediaSent.push({ chatId, mediaType, mediaId });
      return fake.mediaResponse;
    },
    async uploadMedia(data: Uint8Array, opts: { type: string; filename: string }): Promise<any> {
      if (fake.failWith) throw fake.failWith;
      fake.uploads.push({ type: opts.type, filename: opts.filename, byteLength: data.byteLength });
      return fake.uploadResponse;
    },
    async downloadFile(url: string): Promise<{ buffer: Buffer; filename?: string }> {
      if (fake.failWith) throw fake.failWith;
      fake.downloads.push(url);
      return { buffer: fake.downloadBuffer };
    },

    pushMessage(frame: any): void {
      if (messageHandler) messageHandler(frame);
    },
    pushEvent(frame: any): void {
      if (eventHandler) eventHandler(frame);
    },
    pushStatus(status: any): void {
      if (statusHandler) statusHandler(status);
    },
  };
  return fake;
}

/// ---------------------------------------------------------------------------
//> DingTalk stream transport fake (outbound goes via fetchFn, not the transport).
/// ---------------------------------------------------------------------------

export interface DingtalkFake {
  acked: string[];
  connectCalls: number;
  connected: boolean;
  push(payload: any): void;
  connect(): Promise<void>;
  disconnect(): void;
  onRobotMessage(cb: (payload: any) => void): void;
  ack(messageId: string): void;
  isConnected(): boolean;
}

export function makeDingtalkFake(): DingtalkFake {
  let handler: ((payload: any) => void) | null = null;
  const fake: DingtalkFake = {
    acked: [],
    connectCalls: 0,
    connected: false,
    async connect(): Promise<void> {
      fake.connectCalls += 1;
      fake.connected = true;
    },
    disconnect(): void {
      fake.connected = false;
    },
    onRobotMessage(cb): void {
      handler = cb;
    },
    ack(messageId): void {
      fake.acked.push(messageId);
    },
    isConnected(): boolean {
      return fake.connected;
    },
    push(payload: any): void {
      if (handler) handler(payload);
    },
  };
  return fake;
}

/**
 * A capturing `fetchFn` for the DingTalk outbound HTTP path. Records every call
 * and returns `{processQueryKey}` (200). Set `fail` to force a non-200 (retriable)
 * response for the retry/backoff/breaker observation.
 */
export interface DingtalkFetchCapture {
  calls: Array<{ url: string; body: any }>;
  fail: boolean;
  fn: (input: any, init?: any) => Promise<Response>;
}

export function makeDingtalkFetch(): DingtalkFetchCapture {
  const cap: DingtalkFetchCapture = {
    calls: [],
    fail: false,
    fn: async (input: any, init?: any): Promise<Response> => {
      const url = typeof input === "string" ? input : String(input?.url ?? input);
      let body: any = null;
      try {
        body = init?.body ? JSON.parse(String(init.body)) : null;
      } catch {
        body = String(init?.body);
      }
      cap.calls.push({ url, body });
      if (cap.fail) {
        return new Response(JSON.stringify({ code: 500, message: "transient" }), {
          status: 500,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ processQueryKey: "dt-send-1" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  };
  return cap;
}
