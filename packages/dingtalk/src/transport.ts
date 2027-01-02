/**
 * DingTalk Stream transport.
 *
 * Wraps the `dingtalk-stream` SDK's `DWClient` (MIT) behind a small injectable
 * `DingtalkTransport` interface, porting the connection/ACK/callback wiring from
 * openclaw-china `extensions/dingtalk/src/bot-stream-handler.ts` (MIT, version
 * 2026.3.9-1); see /THIRD_PARTY_NOTICES.txt and /vendor/UPSTREAM.md.
 *
 * Stream mode is outbound-connected (design.md D.2): the bridge dials DingTalk's
 * gateway, so no public webhook is required. Keep-alive/reconnect are delegated
 * to the SDK. The `DWClient` is created through an injectable factory so the
 * adapter and this module are unit-testable offline against a fake client.
 */
import {
  DWClient,
  TOPIC_ROBOT,
  type DWClientDownStream,
} from "dingtalk-stream";
import type { DingtalkCredentials } from "./config.js";
import type { Logger } from "./logger.js";

/** A normalized robot-message stream callback payload. */
export interface RobotStreamPayload {
  /** Stream message id (`headers.messageId`) — the dedup + ACK key. */
  messageId: string;
  /** Raw JSON string body (a serialized `DingtalkRawMessage`). */
  data: string;
}

/**
 * The structural subset of `DWClient` this module drives. Declared so a test fake
 * can be injected without depending on the real SDK's private internals.
 */
export interface DWClientLike {
  connect(): Promise<void>;
  disconnect(): void;
  registerCallbackListener(
    topic: string,
    cb: (msg: DWClientDownStream) => void,
  ): unknown;
  socketCallBackResponse(messageId: string, result: unknown): void;
  readonly connected?: boolean;
}

/** An injectable DingTalk stream transport (live `DWClient` or a test fake). */
export interface DingtalkTransport {
  /** Dial the DingTalk gateway and begin receiving callbacks. */
  connect(): Promise<void>;
  /** Close the connection. */
  disconnect(): void;
  /** Register the robot-message handler (last registration wins). */
  onRobotMessage(cb: (payload: RobotStreamPayload) => void): void;
  /** ACK a stream message so DingTalk does not retry it. */
  ack(messageId: string): void;
  /** Whether the underlying socket is currently connected. */
  isConnected(): boolean;
}

export interface StreamTransportOptions {
  creds: DingtalkCredentials;
  /** Delegate keep-alive ping/pong to the SDK (config `keepAlive`). */
  keepAlive?: boolean | undefined;
  log?: Logger | undefined;
  /** Injectable `DWClient` factory (tests pass a fake client). */
  clientFactory?: ((creds: DingtalkCredentials, keepAlive: boolean) => DWClientLike) | undefined;
}

/** Build a real `DWClient`. The SDK constructor accepts clientId/clientSecret/keepAlive. */
function defaultClientFactory(
  creds: DingtalkCredentials,
  keepAlive: boolean,
): DWClientLike {
  return new DWClient({
    clientId: creds.clientId,
    clientSecret: creds.clientSecret,
    keepAlive,
  });
}

/**
 * Create a Stream transport. The SDK callback listener is registered eagerly; the
 * adapter sets its handler via `onRobotMessage` before calling `connect`.
 */
export function createStreamTransport(
  opts: StreamTransportOptions,
): DingtalkTransport {
  const factory = opts.clientFactory ?? defaultClientFactory;
  const client = factory(opts.creds, opts.keepAlive ?? true);
  const log = opts.log;
  let handler: ((payload: RobotStreamPayload) => void) | null = null;

  client.registerCallbackListener(TOPIC_ROBOT, (msg: DWClientDownStream) => {
    const messageId = msg?.headers?.messageId ?? "";
    const data = typeof msg?.data === "string" ? msg.data : "";
    if (handler) handler({ messageId, data });
    else log?.warn("robot message received before a handler was registered");
  });

  return {
    async connect(): Promise<void> {
      await client.connect();
    },
    disconnect(): void {
      client.disconnect();
    },
    onRobotMessage(cb): void {
      handler = cb;
    },
    ack(messageId): void {
      if (!messageId) return;
      try {
        client.socketCallBackResponse(messageId, { success: true });
      } catch (err) {
        log?.warn(
          `failed to ACK stream message: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    },
    isConnected(): boolean {
      return client.connected === true;
    },
  };
}
