/**
 * WeCom WS transport.
 *
 * Wraps the `@wecom/aibot-node-sdk` `WSClient` (a long-lived, outbound-connected
 * WebSocket to WeCom's AI-bot gateway) behind a small injectable `WecomTransport`
 * port, porting the connection/event/reply/send wiring from openclaw-china
 * `extensions/wecom/src/ws-gateway.ts` (MIT, version 2026.3.9-1); see
 * /THIRD_PARTY_NOTICES.txt and /vendor/UPSTREAM.md.
 *
 * Two deliberate thin-adapter changes (design.md D.2/F):
 *   1. The upstream gateway was welded to Moltbot's multi-account runtime, an
 *      "activated conversation" registry, and the agent dispatch loop. Here it is
 *      reduced to a pure transport port: connect/disconnect, inbound event
 *      fan-out (`onMessage`/`onEvent`/`onStatus`), in-turn `reply`, proactive
 *      `sendMessage`/`sendMediaMessage`/`uploadMedia`, and raw `downloadFile`.
 *      All routing/dedup/agent semantics belong to the adapter (Batch 5) + core.
 *   2. `WSClient` is created through an injectable `clientFactory` so this module
 *      is unit-testable offline against a mock client driven over a real `ws`
 *      loopback server (see test/helpers/test-sdk-mock.ts).
 *
 * `WecomTransport` extends `OutboundTransport` (./outbound.js) so the proactive
 * sender accepts the live transport directly.
 */
import { WSClient } from "@wecom/aibot-node-sdk";
import type { WecomWsFrame, WecomWsNativeMediaType } from "./types.js";
import {
  DEFAULT_WECOM_WS_HEARTBEAT_MS,
  DEFAULT_WECOM_WS_RECONNECT_INITIAL_MS,
  type WecomCredentials,
} from "./config.js";
import { resolveWecomWsUrl } from "./ws-protocol.js";
import type { OutboundTransport } from "./outbound.js";
import type { Logger } from "./logger.js";

/**
 * The structural subset of the SDK `WSClient` this module drives. Declared so a
 * test double can be injected without depending on the real SDK's internals.
 */
export interface WSClientLike {
  connect(): unknown;
  disconnect(): void;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  on(event: string, listener: (...args: any[]) => void): unknown;
  readonly isConnected: boolean;
  reply(
    frame: WecomWsFrame,
    body: Record<string, unknown>,
    cmd?: string,
  ): Promise<WecomWsFrame>;
  replyWelcome(
    frame: WecomWsFrame,
    body: Record<string, unknown>,
  ): Promise<WecomWsFrame>;
  sendMessage(
    chatid: string,
    body: Record<string, unknown>,
  ): Promise<WecomWsFrame>;
  replyMedia(
    frame: WecomWsFrame,
    mediaType: WecomWsNativeMediaType,
    mediaId: string,
  ): Promise<WecomWsFrame>;
  sendMediaMessage(
    chatid: string,
    mediaType: WecomWsNativeMediaType,
    mediaId: string,
  ): Promise<WecomWsFrame>;
  uploadMedia(
    fileBuffer: Buffer,
    options: { type: WecomWsNativeMediaType; filename: string },
  ): Promise<{ media_id?: string; type?: string }>;
  /**
   * Download media bytes. Called WITHOUT an aesKey so the SDK returns the raw
   * (still-encrypted) payload; decryption is owned by inbound-download.ts via
   * the ported `decryptWecomMedia` (uniform with webhook mode).
   */
  downloadFile(
    url: string,
    aesKey?: string,
  ): Promise<{ buffer: Buffer; filename?: string }>;
}

/** A connection-lifecycle status pushed to the adapter. */
export interface WecomTransportStatus {
  state:
    | "connected"
    | "authenticated"
    | "reconnecting"
    | "disconnected"
    | "error";
  reason?: string;
  attempt?: number;
  error?: string;
}

/**
 * The injectable WeCom transport (live `WSClient` wrapper or a test fake).
 * Extends the proactive `OutboundTransport` so `createOutboundSender` accepts it.
 */
export interface WecomTransport extends OutboundTransport {
  /** Dial the WeCom gateway (async; readiness arrives via `onStatus`). */
  connect(): void;
  /** Close the connection and detach listeners. */
  disconnect(): void;
  /** Whether the underlying socket is currently connected. */
  isConnected(): boolean;
  /** Register the inbound message-callback handler (last registration wins). */
  onMessage(cb: (frame: WecomWsFrame) => void): void;
  /** Register the inbound event-callback handler (last registration wins). */
  onEvent(cb: (frame: WecomWsFrame) => void): void;
  /** Register the connection-status handler (last registration wins). */
  onStatus(cb: (status: WecomTransportStatus) => void): void;
  /** In-turn reply: send a full frame (cmd + headers.req_id + body). */
  reply(frame: WecomWsFrame): Promise<WecomWsFrame>;
  /** Raw inbound media download (still encrypted; caller decrypts). */
  downloadFile(url: string): Promise<{ buffer: Buffer; filename?: string }>;
}

/** WS connection tuning knobs (config-driven). */
export interface WsTransportTuning {
  heartbeatIntervalMs?: number;
  reconnectInitialDelayMs?: number;
}

/** The SDK's logger shape (subset we forward to). */
export interface SdkLogger {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  debug(message: string, ...args: any[]): void;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  info(message: string, ...args: any[]): void;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  warn(message: string, ...args: any[]): void;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  error(message: string, ...args: any[]): void;
}

export interface WsTransportOptions {
  credentials: WecomCredentials;
  tuning?: WsTransportTuning;
  log?: Logger | undefined;
  /** Injectable `WSClient` factory (tests pass a mock client). */
  clientFactory?:
    | ((
        credentials: WecomCredentials,
        tuning: WsTransportTuning,
        sdkLogger?: SdkLogger,
      ) => WSClientLike)
    | undefined;
}

function stringifyArg(value: unknown): string {
  if (typeof value === "string") return value;
  if (value instanceof Error) return value.stack ?? value.message;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/** Adapt our redacting `Logger` to the SDK's `{debug,info,warn,error}` shape. */
function createSdkLogger(log: Logger): SdkLogger {
  const fmt = (message: string, args: unknown[]): string =>
    args.length === 0
      ? message
      : `${message} ${args.map(stringifyArg).join(" ")}`.trim();
  return {
    debug: (message, ...args) => log.debug(fmt(message, args)),
    info: (message, ...args) => log.info(fmt(message, args)),
    warn: (message, ...args) => log.warn(fmt(message, args)),
    error: (message, ...args) => log.error(fmt(message, args)),
  };
}

/** Build a real SDK `WSClient`. Infinite reconnect; SDK owns keep-alive/backoff. */
function defaultClientFactory(
  credentials: WecomCredentials,
  tuning: WsTransportTuning,
  sdkLogger?: SdkLogger,
): WSClientLike {
  const options: Record<string, unknown> = {
    botId: credentials.botId,
    secret: credentials.secret,
    wsUrl: resolveWecomWsUrl(credentials),
    heartbeatInterval:
      tuning.heartbeatIntervalMs ?? DEFAULT_WECOM_WS_HEARTBEAT_MS,
    reconnectInterval:
      tuning.reconnectInitialDelayMs ?? DEFAULT_WECOM_WS_RECONNECT_INITIAL_MS,
    maxReconnectAttempts: -1,
  };
  if (sdkLogger) options.logger = sdkLogger;
  // The SDK's `WSClient` is an eventemitter3 with richly-typed overloads; the
  // structural `WSClientLike` seam is intentionally looser, so bridge via cast.
  return new WSClient(
    options as unknown as ConstructorParameters<typeof WSClient>[0],
  ) as unknown as WSClientLike;
}

/**
 * Create a WS transport. SDK event listeners are registered eagerly; the adapter
 * sets its handlers via `onMessage`/`onEvent`/`onStatus` before calling
 * `connect`.
 */
export function createWsTransport(opts: WsTransportOptions): WecomTransport {
  const factory = opts.clientFactory ?? defaultClientFactory;
  const tuning: WsTransportTuning = opts.tuning ?? {};
  const sdkLogger = opts.log ? createSdkLogger(opts.log) : undefined;
  const client = factory(opts.credentials, tuning, sdkLogger);
  const log = opts.log;

  let messageHandler: ((frame: WecomWsFrame) => void) | null = null;
  let eventHandler: ((frame: WecomWsFrame) => void) | null = null;
  let statusHandler: ((status: WecomTransportStatus) => void) | null = null;

  const emitStatus = (status: WecomTransportStatus): void => {
    if (statusHandler) statusHandler(status);
  };

  client.on("connected", () => emitStatus({ state: "connected" }));
  client.on("authenticated", () => emitStatus({ state: "authenticated" }));
  client.on("reconnecting", (attempt: unknown) =>
    emitStatus({ state: "reconnecting", attempt: Number(attempt) || 0 }),
  );
  client.on("disconnected", (reason: unknown) =>
    emitStatus({ state: "disconnected", reason: String(reason ?? "") }),
  );
  client.on("error", (err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    log?.warn(`wecom ws sdk error: ${message}`);
    emitStatus({ state: "error", error: message });
  });
  client.on("message", (frame: WecomWsFrame) => {
    if (messageHandler) messageHandler(frame);
    else log?.warn("ws message received before a handler was registered");
  });
  client.on("event", (frame: WecomWsFrame) => {
    if (eventHandler) eventHandler(frame);
    else log?.warn("ws event received before a handler was registered");
  });

  return {
    connect(): void {
      client.connect();
    },
    disconnect(): void {
      try {
        client.disconnect();
      } catch (err) {
        log?.warn(
          `wecom ws disconnect failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    },
    isConnected(): boolean {
      return client.isConnected === true;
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
      const reqId = String(frame.headers?.req_id ?? "").trim();
      if (!reqId) {
        throw new Error("WeCom ws reply frame missing req_id");
      }
      const body = (frame.body ?? {}) as Record<string, unknown>;
      return client.reply({ headers: { req_id: reqId } }, body, frame.cmd);
    },
    async sendMessage(
      chatId: string,
      body: Record<string, unknown>,
    ): Promise<WecomWsFrame> {
      return client.sendMessage(chatId, body);
    },
    async sendMediaMessage(
      chatId: string,
      mediaType: WecomWsNativeMediaType,
      mediaId: string,
    ): Promise<WecomWsFrame> {
      return client.sendMediaMessage(chatId, mediaType, mediaId);
    },
    async uploadMedia(
      data: Uint8Array,
      uploadOpts: { type: WecomWsNativeMediaType; filename: string },
    ): Promise<{ media_id?: string; type?: string }> {
      return client.uploadMedia(Buffer.from(data), uploadOpts);
    },
    async downloadFile(
      url: string,
    ): Promise<{ buffer: Buffer; filename?: string }> {
      // No aesKey -> SDK returns the raw encrypted payload (see WSClientLike).
      return client.downloadFile(url);
    },
  };
}
