/**
 * Shared offline test helpers: a fake Client-Server port, a silent logger, and a
 * valid {@link RelayConfig} factory. Not a `.test.ts`, so vitest never collects it.
 */
import type { RoomMemberState } from "@matrix-china-im/core";
import { createLogger, type Logger } from "../src/logger.js";
import type {
  MatrixClientPort,
  SendResult,
  SyncOptions,
  SyncResponse,
} from "../src/matrix-client.js";
import type { RelayConfig } from "../src/config.js";
import type { MatrixEvent } from "../src/types.js";

export interface SentEvent {
  roomId: string;
  type: string;
  content: Record<string, unknown>;
  txnId: string;
}

export type SendHook = (
  roomId: string,
  type: string,
  content: Record<string, unknown>,
  txnId: string,
) => Promise<SendResult>;

export class FakeMatrixClient implements MatrixClientPort {
  sent: SentEvent[] = [];
  joinedRooms: string[] = [];
  members: Record<string, RoomMemberState[]> = {};
  profiles: Record<string, string | null> = {};
  /** key: `${roomId}|${type}|${stateKey}` */
  state: Record<string, Record<string, unknown> | null> = {};
  /** key: `${roomId}|${eventId}` */
  events: Record<string, MatrixEvent | null> = {};
  syncQueue: SyncResponse[] = [];
  syncCalls: SyncOptions[] = [];
  whoamiUser = "@relay-bot:example";
  /** Optional override for sendEvent (throw to simulate a failure). */
  sendHook: SendHook | null = null;
  private n = 0;

  setState(roomId: string, type: string, stateKey: string, content: Record<string, unknown> | null): void {
    this.state[`${roomId}|${type}|${stateKey}`] = content;
  }

  async whoami(): Promise<{ userId: string }> {
    return { userId: this.whoamiUser };
  }
  async getJoinedRooms(): Promise<string[]> {
    return this.joinedRooms;
  }
  async sync(opts: SyncOptions = {}): Promise<SyncResponse> {
    this.syncCalls.push(opts);
    return this.syncQueue.shift() ?? { next_batch: `batch${this.n++}` };
  }
  async getJoinedMembers(roomId: string): Promise<RoomMemberState[]> {
    return this.members[roomId] ?? [];
  }
  async getProfileDisplayName(mxid: string): Promise<string | null> {
    return this.profiles[mxid] ?? null;
  }
  async getRoomEvent(roomId: string, eventId: string): Promise<MatrixEvent | null> {
    return this.events[`${roomId}|${eventId}`] ?? null;
  }
  async getStateEvent(
    roomId: string,
    type: string,
    stateKey: string,
  ): Promise<Record<string, unknown> | null> {
    return this.state[`${roomId}|${type}|${stateKey}`] ?? null;
  }
  async sendEvent(
    roomId: string,
    type: string,
    content: Record<string, unknown>,
    txnId: string,
  ): Promise<SendResult> {
    this.sent.push({ roomId, type, content, txnId });
    if (this.sendHook) return this.sendHook(roomId, type, content, txnId);
    return { eventId: `$sent${++this.n}` };
  }
  async sendStateEvent(
    roomId: string,
    type: string,
    stateKey: string,
    content: Record<string, unknown>,
  ): Promise<SendResult> {
    this.sent.push({ roomId, type, content, txnId: `state:${stateKey}` });
    return { eventId: `$state${++this.n}` };
  }
}

export function silentLogger(): Logger {
  return createLogger("test", { level: "error", log: () => {}, error: () => {} });
}

export function makeConfig(overrides: Partial<RelayConfig> = {}): RelayConfig {
  return {
    homeserverUrl: "https://matrix.example",
    accessToken: "syt_secret_token",
    botMxid: "@relay-bot:example",
    hubRoomIds: ["!hub:example"],
    mode: "bidirectional",
    portals: [
      { portalRoomId: "!wechat:example", platform: "wechat_personal", hubRoomId: "!hub:example" },
      { portalRoomId: "!dingtalk:example", platform: "dingtalk", hubRoomId: "!hub:example" },
    ],
    discovery: "manual",
    attributionFormat: "{platform} / {name}",
    routing: { mode: "reply_to_only", defaultTarget: null, rejectUnroutable: true },
    allowMultiplePortalsPerPlatform: false,
    allowedHubSenders: [],
    allowBots: false,
    mediaEnabled: false,
    outboundEnabled: false,
    dbPath: ":memory:",
    instanceLock: "hub-relay",
    healthPort: 9010,
    syncTimeoutMs: 30_000,
    initialSyncTimelineLimit: 50,
    seenEventsTtlMs: 86_400_000,
    ...overrides,
  };
}

export function textEvent(overrides: Partial<MatrixEvent> = {}): MatrixEvent {
  return {
    type: "m.room.message",
    event_id: `$e${Math.random().toString(36).slice(2, 8)}`,
    sender: "@someone:example",
    origin_server_ts: 1_700_000_000_000,
    content: { msgtype: "m.text", body: "hello" },
    ...overrides,
  };
}
