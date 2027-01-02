/**
 * Typed contracts (design.md Part F). These interfaces are a *projection of the
 * AMSS* (docs/specs/adapter-message-semantics.md); the Rust core mirrors them natively.
 */

export type Platform = "wechat_personal" | "wecom" | "dingtalk";

/** Group admission mode (AMSS GA-*). */
export type GroupMode = "all" | "mention-only";

export interface AdapterCapabilities {
  group: boolean;
  media: boolean;
  replies: boolean;
  cards: boolean;
  maxMediaBytes: number;
  transport: "stream" | "websocket";
}

/**
 * Media bytes. design.md F.1 names `Buffer` for TS; we use the portable
 * `Uint8Array` supertype (Node `Buffer` is a `Uint8Array`), which maps cleanly to
 * Rust `bytes::Bytes`.
 */
export interface MediaAttachment {
  mimeType: string;
  filename: string;
  data: Uint8Array;
}

export interface InboundMessage {
  platform: Platform;
  remoteConversationId: string;
  conversationName: string;
  isGroup: boolean;
  remoteSenderId: string;
  senderName: string;
  remoteMessageId: string;
  /** ms since epoch UTC (AMSS TS-1). */
  timestamp: number;
  text?: string;
  media?: MediaAttachment[];
  replyToRemoteMessageId?: string;
  senderAvatarUrl?: string;
}

export interface OutboundMessage {
  platform: Platform;
  remoteConversationId: string;
  senderDisplayName: string;
  text?: string;
  media?: MediaAttachment[];
  replyToRemoteMessageId?: string;
}

export interface SendResult {
  ok: boolean;
  retriable: boolean;
  remoteMessageId?: string;
  errorCode?: string;
}

export interface AdapterStatus {
  connected: boolean;
  accounts: number;
  lastEventAt?: number;
  lastError?: string;
}

export interface RemoteAdapter {
  readonly platform: Platform;
  readonly capabilities: AdapterCapabilities;
  start(): Promise<void>;
  stop(): Promise<void>;
  on(event: "message", handler: (m: InboundMessage) => void): void;
  on(event: "status", handler: (s: AdapterStatus) => void): void;
  send(out: OutboundMessage): Promise<SendResult>;
  getStatus(): AdapterStatus;
}
