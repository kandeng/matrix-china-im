/**
 * WeCom `RemoteAdapter` implementation.
 *
 * Re-implements the inbound dispatch of openclaw-china
 * `extensions/wecom/src/{ws-gateway,monitor,bot}.ts` (MIT, version 2026.3.9-1) as
 * a thin adapter behind the core `RemoteAdapter` contract (DESIGN.md Part D.2/F/L).
 * The upstream Moltbot `ChannelPlugin`, multi-account runtime, and inline agent
 * dispatchers are NON-GOALS here (one bridge == one account); this adapter's only
 * job is:
 *
 *   WS frame / webhook callback -> normalize -> dedup -> admission gate ->
 *     media download+decrypt (core-gated) -> emit core `InboundMessage`.
 *
 * Two transports are supported and selected by config `mode`:
 *   - `ws`      : the Batch 4 `createWsTransport` (live `WSClient` wrapper). In-turn
 *                 streaming replies are enabled by registering a reply-context
 *                 (./reply-context.js) per inbound message; proactive sends go
 *                 through `createOutboundSender` (./outbound.js).
 *   - `webhook` : the Batch 5 `registerWecomWebhookTarget` HTTP callback
 *                 (./webhook.js). Proactive sends are delivered out-of-band to the
 *                 single-use `response_url` (./outbound-reply.js).
 *
 * All *generic* semantics stay in @matrix-china-im/core (AMSS): group derivation
 * (ID-3), timestamps (TS-2), sanitization (SANITIZE-*), group admission (GA-*),
 * and media size/mime gating + F.3 failure notices (MEDIA-*). Everything
 * side-effecting is injectable (transport factory, fetch, clock, webhook
 * registrar, logger) so the whole adapter runs offline against recorded fixtures —
 * the DESIGN.md Part L verifier constraint.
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
import type { WecomBridgeConfig, WecomCredentials } from "./config.js";
import {
  groupModeFromConfig,
  maxMediaBytes,
  resolveWecomCredentials,
} from "./config.js";
import {
  createOutboundSender,
  resolveProactiveChatId,
  type OutboundSender,
} from "./outbound.js";
import {
  createWsTransport,
  type WecomTransport,
  type WecomTransportStatus,
  type WsTransportOptions,
} from "./transport.js";
import { normalizeWecomWsCallback } from "./ws-protocol.js";
import { rawToInbound, resolveMentionedBot } from "./inbound.js";
import { describeInboundMedia } from "./inbound-media.js";
import {
  downloadInboundMedia,
  type InboundDownloadParams,
  type InboundDownloadTransport,
} from "./inbound-download.js";
import {
  clearWecomWsReplyContextsForAccount,
  registerWecomWsEventContext,
  registerWecomWsMessageContext,
} from "./reply-context.js";
import {
  registerWecomWebhookTarget,
  type WecomWebhookTarget,
} from "./webhook.js";
import { consumeResponseUrl } from "./outbound-reply.js";
import type { WecomInboundMessage, WecomWsFrame } from "./types.js";
import { createLogger, type Logger } from "./logger.js";

/** Message-level dedup TTL (ms). */
const MESSAGE_DEDUP_TTL_MS = 60_000;
/** Bound the dedup map so a long-lived process cannot leak memory. */
const MESSAGE_DEDUP_MAX_ENTRIES = 10_000;
/** Single-account bridge: a fixed account id keys reply/response registries. */
const DEFAULT_ACCOUNT_ID = "default";

/** Injectable fetch (webhook response_url replies + webhook media download). */
export type WecomFetchFn = typeof fetch;

export interface WecomAdapterDeps {
  /** Injectable clock (ms) for dedup/timestamps. */
  now?: (() => number) | undefined;
  log?: Logger | undefined;
  /** Injectable WS transport factory (tests pass a fake transport). */
  transportFactory?: ((opts: WsTransportOptions) => WecomTransport) | undefined;
  /** Injectable fetch for webhook-mode replies + media download. */
  fetchFn?: WecomFetchFn | undefined;
  /** Injectable webhook registrar (tests capture the target). */
  webhookRegistrar?: ((target: WecomWebhookTarget) => () => void) | undefined;
}

/**
 * Bridge-local admission policy (DM/group allow-lists). The generic mention gate
 * (AMSS GA-*) stays in core; this layer only applies the operator's allow-lists
 * and the on/off switches, which are WeCom-bridge config, not AMSS rules.
 */
function passesPolicy(config: WecomBridgeConfig, inbound: InboundMessage): boolean {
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
  if (config.dmPolicy === "disabled") return false;
  if (
    config.dmPolicy === "allowlist" &&
    !config.allowFrom.includes(inbound.remoteSenderId)
  ) {
    return false;
  }
  return true;
}

/** Create a WeCom `RemoteAdapter`. */
export function createWecomAdapter(
  config: WecomBridgeConfig,
  deps: WecomAdapterDeps = {},
): RemoteAdapter {
  const now = deps.now ?? ((): number => Date.now());
  const log = deps.log ?? createLogger("wecom:adapter");
  const transportFactory = deps.transportFactory ?? createWsTransport;
  const webhookRegistrar = deps.webhookRegistrar ?? registerWecomWebhookTarget;

  const capabilities: AdapterCapabilities = {
    group: true,
    media: true,
    replies: true, // WeCom supports quote/reply-to (AMSS QUOTE-*).
    cards: true, // template cards via update_template_card.
    maxMediaBytes: maxMediaBytes(config),
    transport: "websocket",
  };

  const messageHandlers: Array<(m: InboundMessage) => void> = [];
  const statusHandlers: Array<(s: AdapterStatus) => void> = [];

  let accountId = DEFAULT_ACCOUNT_ID;
  let creds: WecomCredentials | undefined;
  let transport: WecomTransport | undefined;
  let outbound: OutboundSender | undefined;
  let downloader: InboundDownloadTransport | undefined;
  let unregisterWebhook: (() => void) | undefined;
  let connected = false;
  let lastEventAt: number | undefined;
  let lastError: string | undefined;

  // Message-level dedup: msgid -> expiry timestamp (ms).
  const seen = new Map<string, number>();

  function isDuplicate(messageId: string): boolean {
    if (!messageId) return false;
    const t = now();
    const expiry = seen.get(messageId);
    if (expiry !== undefined && expiry > t) return true;
    seen.set(messageId, t + MESSAGE_DEDUP_TTL_MS);
    if (seen.size > MESSAGE_DEDUP_MAX_ENTRIES) {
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

  /** A fetch-backed raw downloader for webhook mode (no WS transport). */
  function makeWebhookDownloader(): InboundDownloadTransport | undefined {
    const f = deps.fetchFn ?? (typeof fetch !== "undefined" ? fetch : undefined);
    if (!f) return undefined;
    return {
      async downloadFile(url: string): Promise<{ buffer: Buffer; filename?: string }> {
        const res = await f(url);
        if (!res.ok) throw new Error(`download failed: ${res.status}`);
        return { buffer: Buffer.from(await res.arrayBuffer()) };
      },
    };
  }

  /** Download + core-gate every inbound media descriptor, attaching survivors. */
  async function attachMedia(
    msg: WecomInboundMessage,
    inbound: InboundMessage,
  ): Promise<void> {
    const descriptors = describeInboundMedia(msg);
    if (descriptors.length === 0) return;
    if (!downloader) {
      log.warn("inbound media present but no downloader is available");
      return;
    }

    // Webhook mode has no per-message aeskey: fall back to the account key.
    const fallbackAesKey =
      creds?.mode === "webhook" ? creds.encodingAESKey : undefined;

    const attachments: MediaAttachment[] = [];
    for (const descriptor of descriptors) {
      const params: InboundDownloadParams = {
        descriptor,
        maxBytes: capabilities.maxMediaBytes,
      };
      if (fallbackAesKey) params.fallbackAesKey = fallbackAesKey;
      const res = await downloadInboundMedia(params, {
        transport: downloader,
        log,
      });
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

  /** Shared inbound pipeline: dedup -> normalize -> policy -> admission -> media. */
  async function processInbound(
    msg: WecomInboundMessage,
    ctx: { receivedAt: number },
  ): Promise<void> {
    const messageId = typeof msg.msgid === "string" ? msg.msgid.trim() : "";
    if (messageId && isDuplicate(messageId)) {
      log.debug(`duplicate wecom message ignored: ${messageId}`);
      return;
    }

    const inbound = rawToInbound(msg, { receivedAt: ctx.receivedAt });

    if (!passesPolicy(config, inbound)) {
      log.debug(`message dropped by policy: ${inbound.remoteConversationId}`);
      return;
    }

    const admission = admitGroupMessage({
      isGroup: inbound.isGroup,
      capabilitiesGroup: capabilities.group,
      mode: groupModeFromConfig(config),
      mentionsSelf: resolveMentionedBot(msg),
      quoteToSelf: false,
    });
    if (!admission.admit) {
      log.debug(`group message not admitted (${admission.reason})`);
      return;
    }

    await attachMedia(msg, inbound);

    lastEventAt = ctx.receivedAt;
    emitMessage(inbound);
  }

  /** Build the injectable in-turn send used by the WS reply-context. */
  function makeWsSend(t: WecomTransport): (frame: WecomWsFrame) => Promise<void> {
    return async (frame: WecomWsFrame): Promise<void> => {
      await t.reply(frame);
    };
  }

  function mapEventKind(
    eventType: string,
  ): "template_card_event" | "enter_chat" | "feedback_event" | undefined {
    if (eventType === "template_card_event") return "template_card_event";
    if (eventType === "enter_chat") return "enter_chat";
    if (eventType === "feedback_event") return "feedback_event";
    return undefined;
  }

  /** Handle a raw WS frame (message or event callback). */
  function handleWsFrame(frame: WecomWsFrame): void {
    const cb = normalizeWecomWsCallback(frame);
    if (!cb) {
      log.debug("ignoring non-callback ws frame");
      return;
    }
    const receivedAt = now();

    if (cb.kind === "event") {
      const kind = mapEventKind(cb.eventType ?? "");
      if (kind && transport) {
        registerWecomWsEventContext({
          accountId,
          reqId: cb.reqId,
          to: cb.target,
          kind,
          send: makeWsSend(transport),
        });
      }
      // Events (enter_chat / card / feedback) are not forwarded as messages.
      return;
    }

    if (transport) {
      registerWecomWsMessageContext({
        accountId,
        reqId: cb.reqId,
        to: cb.target,
        send: makeWsSend(transport),
      });
    }
    void processInbound(cb.msg, { receivedAt });
  }

  function handleTransportStatus(status: WecomTransportStatus): void {
    switch (status.state) {
      case "connected":
      case "authenticated":
        connected = true;
        lastError = undefined;
        break;
      case "reconnecting":
        connected = false;
        break;
      case "disconnected":
        connected = false;
        if (status.reason) lastError = status.reason;
        break;
      case "error":
        connected = false;
        if (status.error) lastError = status.error;
        break;
    }
    emitStatus();
  }

  /** Webhook-mode proactive sender: deliver to the single-use response_url. */
  function createWebhookSender(id: string): OutboundSender {
    return {
      async send(out: OutboundMessage): Promise<SendResult> {
        const to = resolveProactiveChatId(out.remoteConversationId);
        const url = consumeResponseUrl({ accountId: id, to });
        if (!url) {
          return { ok: false, retriable: false, errorCode: "no_response_url" };
        }
        const f = deps.fetchFn ?? (typeof fetch !== "undefined" ? fetch : undefined);
        if (!f) {
          return { ok: false, retriable: false, errorCode: "not_started" };
        }
        const text = (out.text ?? "").trim();
        if (out.media && out.media.length > 0) {
          log.info("webhook proactive media is unsupported; media dropped");
        }
        if (!text) {
          // Nothing to deliver: treat as a no-op success (url already consumed).
          return { ok: true, retriable: false };
        }
        try {
          const res = await f(url, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              msgtype: "markdown",
              markdown: { content: text },
            }),
          });
          if (!res.ok) {
            return {
              ok: false,
              retriable: res.status >= 500 || res.status === 429,
            };
          }
          return { ok: true, retriable: false };
        } catch (err) {
          log.warn(
            `webhook response_url send failed: ${err instanceof Error ? err.message : String(err)}`,
          );
          return { ok: false, retriable: true };
        }
      },
    };
  }

  return {
    platform: "wecom",
    capabilities,

    async start(): Promise<void> {
      creds = resolveWecomCredentials(config);
      if (!creds) {
        lastError = `missing credentials for mode "${config.mode}"`;
        connected = false;
        log.error("cannot start WeCom adapter: credentials not configured");
        emitStatus();
        return;
      }
      accountId = DEFAULT_ACCOUNT_ID;

      if (creds.mode === "ws") {
        const t = transportFactory({
          credentials: creds,
          tuning: {
            heartbeatIntervalMs: config.heartbeatIntervalMs,
            reconnectInitialDelayMs: config.reconnectInitialDelayMs,
          },
          log,
        });
        transport = t;
        downloader = t;
        outbound = createOutboundSender(
          {
            textChunkLimit: config.textChunkLimit,
            maxMediaBytes: capabilities.maxMediaBytes,
          },
          { transport: t, log },
        );
        t.onMessage((frame) => handleWsFrame(frame));
        t.onEvent((frame) => handleWsFrame(frame));
        t.onStatus((status) => handleTransportStatus(status));
        try {
          t.connect();
          connected = t.isConnected();
          lastError = undefined;
          log.info("WeCom ws transport connecting");
        } catch (err) {
          connected = false;
          lastError = err instanceof Error ? err.message : String(err);
          log.error(`WeCom ws connect failed: ${lastError}`);
        }
      } else {
        outbound = createWebhookSender(accountId);
        downloader = makeWebhookDownloader();
        unregisterWebhook = webhookRegistrar({
          path: config.webhookPath,
          account: {
            accountId,
            token: creds.token,
            encodingAESKey: creds.encodingAESKey,
            receiveId: creds.receiveId,
          },
          onMessage: (msg, meta) => {
            void processInbound(msg, { receivedAt: meta.receivedAt });
          },
          log,
        });
        connected = true;
        lastError = undefined;
        log.info(`WeCom webhook listening on ${config.webhookPath}`);
      }
      emitStatus();
    },

    async stop(): Promise<void> {
      try {
        transport?.disconnect();
      } catch (err) {
        log.warn(
          `error during ws disconnect: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      if (unregisterWebhook) {
        try {
          unregisterWebhook();
        } catch (err) {
          log.warn(
            `error unregistering webhook: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        unregisterWebhook = undefined;
      }
      clearWecomWsReplyContextsForAccount(accountId);
      connected = false;
      transport = undefined;
      outbound = undefined;
      downloader = undefined;
      seen.clear();
      emitStatus();
    },

    on(
      event: "message" | "status",
      handler: ((m: InboundMessage) => void) | ((s: AdapterStatus) => void),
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
