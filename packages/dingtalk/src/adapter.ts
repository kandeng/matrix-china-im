/**
 * DingTalk `RemoteAdapter` implementation.
 *
 * Re-implements the inbound dispatch of openclaw-china
 * `extensions/dingtalk/src/{bot-stream-handler,bot-handler}.ts` (MIT, version
 * 2026.3.9-1) as a thin adapter behind the core `RemoteAdapter` contract
 * (DESIGN.md Part F/L). The upstream Moltbot `ChannelPlugin`, agent-routing, and
 * real-time reply dispatchers are NON-GOALS here (one bridge == one account);
 * this adapter's only job is:
 *
 *   Stream payload -> ACK -> stream-level dedup -> parse -> normalize
 *     (rawToInbound) -> admission gate -> media download (core-gated) -> emit.
 *
 * All *generic* semantics stay in @matrix-china-im/core (AMSS): group derivation
 * (ID-3), timestamps (TS-2), sanitization (SANITIZE-*), group admission (GA-*),
 * and media size/mime gating + F.3 failure notices (MEDIA-*). Outbound is
 * delegated to `createOutboundSender` (Batch 3).
 *
 * Everything side-effecting is injectable (transport factory, fetch, clock,
 * token manager, logger) so the whole adapter runs offline against recorded
 * fixtures — the DESIGN.md Part L verifier constraint.
 */
import {
  admitGroupMessage,
  buildMediaFailureNotice,
  type AdapterCapabilities,
  type AdapterStatus,
  type InboundMessage,
  type MediaAttachment,
  type OutboundMessage,
  type RemoteAdapter,
  type SendResult,
} from "@matrix-china-im/core";
import type {
  DingtalkBridgeConfig,
  DingtalkCredentials,
} from "./config.js";
import {
  groupModeFromConfig,
  maxMediaBytes,
  resolveDingtalkCredentials,
} from "./config.js";
import { createTokenManager, type TokenManager } from "./token.js";
import { createOutboundSender, type OutboundSender } from "./outbound.js";
import {
  createStreamTransport,
  type DingtalkTransport,
  type RobotStreamPayload,
  type StreamTransportOptions,
} from "./transport.js";
import { rawToInbound, resolveMentionedBot } from "./inbound.js";
import { describeInboundMedia } from "./inbound-media.js";
import { downloadInboundMedia } from "./inbound-download.js";
import type { DingtalkRawMessage } from "./types.js";
import { createLogger, type Logger } from "./logger.js";
import type { FetchFn } from "./http.js";

/** Stream-level dedup TTL (ms) — mirrors upstream MESSAGE_DEDUP_TTL_MS. */
const MESSAGE_DEDUP_TTL_MS = 60_000;
/** Bound the dedup map so a long-lived process cannot leak memory. */
const MESSAGE_DEDUP_MAX_ENTRIES = 10_000;

export interface DingtalkAdapterDeps {
  /** Injectable fetch for the outbound + inbound-download HTTP paths. */
  fetchFn?: FetchFn | undefined;
  /** Injectable clock (ms) for dedup/timestamps. */
  now?: (() => number) | undefined;
  log?: Logger | undefined;
  /** Injectable token manager (shared by outbound + inbound download). */
  tokens?: TokenManager | undefined;
  /** Injectable transport factory (tests pass a fake stream transport). */
  transportFactory?: ((opts: StreamTransportOptions) => DingtalkTransport) | undefined;
}

/**
 * Bridge-local admission policy (DM/group allow-lists). The generic mention gate
 * (AMSS GA-*) stays in core; this layer only applies the operator's allow-lists
 * and the group on/off switch, which are DingTalk-bridge config, not AMSS rules.
 */
function passesPolicy(
  config: DingtalkBridgeConfig,
  inbound: InboundMessage,
): boolean {
  if (inbound.isGroup) {
    if (config.groupPolicy === "disabled") return false;
    if (
      config.groupPolicy === "allowlist" &&
      !config.groupAllowFrom.includes(inbound.remoteConversationId)
    ) {
      return false;
    }
    return true;
  }
  if (
    config.dmPolicy === "allowlist" &&
    !config.allowFrom.includes(inbound.remoteSenderId)
  ) {
    return false;
  }
  return true;
}

/** Create a DingTalk `RemoteAdapter`. */
export function createDingtalkAdapter(
  config: DingtalkBridgeConfig,
  deps: DingtalkAdapterDeps = {},
): RemoteAdapter {
  const now = deps.now ?? ((): number => Date.now());
  const log = deps.log ?? createLogger("dingtalk:adapter");
  const tokens =
    deps.tokens ?? createTokenManager({ fetchFn: deps.fetchFn, now });
  const transportFactory = deps.transportFactory ?? createStreamTransport;

  const capabilities: AdapterCapabilities = {
    group: true,
    media: true,
    replies: false, // DingTalk robot API has no first-class reply-to; QUOTE-* N/A.
    cards: config.enableAICard,
    maxMediaBytes: maxMediaBytes(config),
    transport: "stream",
  };

  const messageHandlers: Array<(m: InboundMessage) => void> = [];
  const statusHandlers: Array<(s: AdapterStatus) => void> = [];

  let creds: DingtalkCredentials | undefined;
  let transport: DingtalkTransport | undefined;
  let outbound: OutboundSender | undefined;
  let connected = false;
  let lastEventAt: number | undefined;
  let lastError: string | undefined;

  // Stream-level dedup: messageId -> expiry timestamp (ms).
  const seen = new Map<string, number>();

  function isDuplicate(messageId: string): boolean {
    if (!messageId) return false;
    const t = now();
    const expiry = seen.get(messageId);
    if (expiry !== undefined && expiry > t) return true;
    seen.set(messageId, t + MESSAGE_DEDUP_TTL_MS);
    if (seen.size > MESSAGE_DEDUP_MAX_ENTRIES) {
      // Evict expired (or oldest-inserted) entries to stay bounded.
      for (const [k, exp] of seen) {
        if (exp <= t) seen.delete(k);
        if (seen.size <= MESSAGE_DEDUP_MAX_ENTRIES) break;
      }
    }
    return false;
  }

  function buildStatus(): AdapterStatus {
    const status: AdapterStatus = {
      connected,
      accounts: connected ? 1 : 0,
    };
    if (lastEventAt !== undefined) status.lastEventAt = lastEventAt;
    if (lastError !== undefined) status.lastError = lastError;
    return status;
  }

  function emitStatus(): void {
    const status = buildStatus();
    for (const h of statusHandlers) h(status);
  }

  function emitMessage(m: InboundMessage): void {
    for (const h of messageHandlers) h(m);
  }

  /** Download + core-gate every inbound media descriptor, attaching survivors. */
  async function attachMedia(
    raw: DingtalkRawMessage,
    inbound: InboundMessage,
    activeCreds: DingtalkCredentials,
  ): Promise<void> {
    const descriptors = describeInboundMedia(raw);
    if (descriptors.length === 0) return;

    const attachments: MediaAttachment[] = [];
    for (const descriptor of descriptors) {
      const res = await downloadInboundMedia(
        {
          creds: activeCreds,
          descriptor,
          maxBytes: capabilities.maxMediaBytes,
        },
        { tokens, fetchFn: deps.fetchFn, log },
      );
      if (res.ok) {
        attachments.push(res.attachment);
        continue;
      }
      // F.3: the text part survives; each failed attachment becomes a notice.
      const noticeOpts: { filename?: string } = {};
      if (res.filename !== undefined) noticeOpts.filename = res.filename;
      const notice = buildMediaFailureNotice(res.error, noticeOpts);
      log.info(`inbound media-failure notice: ${notice.body}`);
    }
    if (attachments.length > 0) inbound.media = attachments;
  }

  async function handlePayload(payload: RobotStreamPayload): Promise<void> {
    // ACK immediately so DingTalk does not retry while we process (upstream order).
    transport?.ack(payload.messageId);

    if (isDuplicate(payload.messageId)) {
      log.debug(`duplicate stream message ignored: ${payload.messageId}`);
      return;
    }

    let raw: DingtalkRawMessage;
    try {
      raw = JSON.parse(payload.data) as DingtalkRawMessage;
    } catch (err) {
      log.warn(
        `failed to parse stream payload: ${err instanceof Error ? err.message : String(err)}`,
      );
      return;
    }
    if (!raw || typeof raw !== "object") return;
    if (payload.messageId && raw.streamMessageId === undefined) {
      raw.streamMessageId = payload.messageId;
    }

    const receivedAt = now();
    const inbound = rawToInbound(raw, { receivedAt });

    // Bridge-local allow-list policy first, then the core mention gate (GA-*).
    if (!passesPolicy(config, inbound)) {
      log.debug(`message dropped by policy: ${inbound.remoteConversationId}`);
      return;
    }
    const admission = admitGroupMessage({
      isGroup: inbound.isGroup,
      capabilitiesGroup: capabilities.group,
      mode: groupModeFromConfig(config),
      mentionsSelf: resolveMentionedBot(raw),
      quoteToSelf: false, // DingTalk robot API surfaces no reply-to (replies=false).
    });
    if (!admission.admit) {
      log.debug(`group message not admitted (${admission.reason})`);
      return;
    }

    if (creds !== undefined) {
      await attachMedia(raw, inbound, creds);
    }

    lastEventAt = receivedAt;
    emitMessage(inbound);
  }

  return {
    platform: "dingtalk",
    capabilities,

    async start(): Promise<void> {
      creds = resolveDingtalkCredentials(config);
      if (!creds) {
        lastError = "missing clientId/clientSecret";
        connected = false;
        log.error("cannot start DingTalk adapter: credentials not configured");
        emitStatus();
        return;
      }

      outbound = createOutboundSender(
        {
          textChunkLimit: config.textChunkLimit,
          maxMediaBytes: capabilities.maxMediaBytes,
        },
        { creds, fetchFn: deps.fetchFn, now, log, tokens },
      );

      transport = transportFactory({
        creds,
        keepAlive: config.keepAlive,
        log,
      });
      transport.onRobotMessage((payload) => {
        void handlePayload(payload);
      });

      try {
        await transport.connect();
        connected = true;
        lastError = undefined;
        log.info("DingTalk stream connected");
      } catch (err) {
        connected = false;
        lastError = err instanceof Error ? err.message : String(err);
        log.error(`DingTalk stream connect failed: ${lastError}`);
      }
      emitStatus();
    },

    async stop(): Promise<void> {
      try {
        transport?.disconnect();
      } catch (err) {
        log.warn(
          `error during disconnect: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      connected = false;
      transport = undefined;
      outbound = undefined;
      seen.clear();
      emitStatus();
    },

    on(
      event: "message" | "status",
      handler:
        | ((m: InboundMessage) => void)
        | ((s: AdapterStatus) => void),
    ): void {
      if (event === "message") {
        messageHandlers.push(handler as (m: InboundMessage) => void);
      } else {
        statusHandlers.push(handler as (s: AdapterStatus) => void);
      }
    },

    async send(out: OutboundMessage): Promise<SendResult> {
      if (!outbound) {
        return { ok: false, retriable: false, errorCode: "not_started" };
      }
      return outbound.send(out);
    },

    getStatus(): AdapterStatus {
      return buildStatus();
    },
  };
}
