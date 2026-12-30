/**
 * Offline test doubles for the DingTalk stream transport.
 *
 * `makeFakeTransport` records connect/disconnect/ack calls and lets a test push
 * `RobotStreamPayload`s through the registered handler, so the adapter can be
 * exercised end-to-end with zero network access (DESIGN.md Part L verifier).
 */
import type {
  DingtalkTransport,
  DWClientLike,
  RobotStreamPayload,
} from "../../src/transport.js";
import type { DWClientDownStream } from "dingtalk-stream";

export interface FakeTransport extends DingtalkTransport {
  /** Push a payload through the registered robot-message handler. */
  push(payload: RobotStreamPayload): void;
  /** Recorded ACKed stream message ids. */
  acked: string[];
  connectCalls: number;
  disconnectCalls: number;
  connected: boolean;
}

/** Build a fake `DingtalkTransport` for adapter tests. */
export function makeFakeTransport(): FakeTransport {
  let handler: ((payload: RobotStreamPayload) => void) | null = null;
  const fake: FakeTransport = {
    acked: [],
    connectCalls: 0,
    disconnectCalls: 0,
    connected: false,
    async connect(): Promise<void> {
      fake.connectCalls += 1;
      fake.connected = true;
    },
    disconnect(): void {
      fake.disconnectCalls += 1;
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
    push(payload): void {
      if (handler) handler(payload);
    },
  };
  return fake;
}

/** A minimal fake `DWClientLike` for exercising `createStreamTransport`. */
export interface FakeDWClient extends DWClientLike {
  /** Fire a robot callback as the SDK would. */
  emitRobot(messageId: string, data: string): void;
  connectCalls: number;
  disconnectCalls: number;
  acked: Array<{ messageId: string; result: unknown }>;
  live: boolean;
}

export function makeFakeDWClient(): FakeDWClient {
  let cb: ((msg: DWClientDownStream) => void) | null = null;
  let connectedFlag = false;
  const client: FakeDWClient = {
    connectCalls: 0,
    disconnectCalls: 0,
    acked: [],
    live: false,
    get connected(): boolean {
      return connectedFlag;
    },
    async connect(): Promise<void> {
      client.connectCalls += 1;
      client.live = true;
      connectedFlag = true;
    },
    disconnect(): void {
      client.disconnectCalls += 1;
      client.live = false;
      connectedFlag = false;
    },
    registerCallbackListener(_topic, listener): unknown {
      cb = listener;
      return client;
    },
    socketCallBackResponse(messageId, result): void {
      client.acked.push({ messageId, result });
    },
    emitRobot(messageId, data): void {
      if (cb) {
        cb({
          specVersion: "1.0",
          type: "CALLBACK",
          headers: {
            appId: "app",
            connectionId: "conn",
            contentType: "application/json",
            messageId,
            time: "0",
            topic: "/v1.0/im/bot/messages/get",
          },
          data,
        });
      }
    },
  };
  return client;
}
