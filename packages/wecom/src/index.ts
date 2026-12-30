/**
 * @matrix-china-im/wecom - WeCom bridge (M3).
 *
 * A thin `RemoteAdapter` on @matrix-china-im/core (DESIGN.md Parts D.2/F/L),
 * porting the MIT WeCom transport from openclaw-china `extensions/wecom/`
 * (see /THIRD_PARTY_NOTICES.txt and /vendor/UPSTREAM.md). Two transports are
 * supported: `ws` (WSClient long-connection, outbound-connected) and `webhook`
 * (public HTTP + AES signature verification). All generic semantics (identity,
 * timestamps, sanitization, group admission, media gating, F.3 notices) live in
 * core.
 *
 * AS id: matrix-china-wecom | ghost namespace: @wc_* (core PLATFORM_PREFIX "wc",
 * see ghostLocalpart) | port: 127.0.0.1:9002.
 */
export const ADAPTER = {
  platform: "wecom",
  asId: "matrix-china-wecom",
  ghostNamespace: "@wc_",
  port: 9002,
} as const;

// Wire types.
export * from "./types.js";
// Config + credentials.
export * from "./config.js";
// Redacting logger.
export * from "./logger.js";
// Signing / encryption primitives (webhook signature + media AES decrypt).
export * from "./crypto.js";
// WS protocol frame builders + callback normalization.
export * from "./ws-protocol.js";
// Inbound media descriptors (pure parse; no download).
export * from "./inbound-media.js";
// Inbound normalization -> core InboundMessage.
export * from "./inbound.js";
// Native WS reply media (base64 image items from decoded bytes).
export * from "./ws-media.js";
// In-turn streaming reply context (register -> placeholder -> chunks -> finish).
export * from "./reply-context.js";
// Proactive outbound send (markdown chunking + native media) -> core SendResult.
export * from "./outbound.js";
// WS transport port + live WSClient wrapper (injectable clientFactory).
export * from "./transport.js";
// Inbound media download + AES decrypt + core MEDIA-1/2 gating.
export * from "./inbound-download.js";
// Webhook reply endpoints (response_url store + temp-media serving).
export * from "./outbound-reply.js";
// Webhook transport (URL verification + encrypted callback decode + registry).
export * from "./webhook.js";
// The RemoteAdapter (mode-selectable WS vs webhook).
export * from "./adapter.js";
