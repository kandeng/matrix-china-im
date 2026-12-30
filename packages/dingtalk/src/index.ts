/**
 * @matrix-china-im/dingtalk - DingTalk bridge (M2).
 *
 * A thin `RemoteAdapter` on @matrix-china-im/core (DESIGN.md Parts D.1/F/L),
 * porting the MIT DingTalk Stream transport from openclaw-china
 * `extensions/dingtalk/` (see /THIRD_PARTY_NOTICES.txt and /vendor/UPSTREAM.md).
 * Stream mode is outbound-connected (no public webhook); all generic semantics
 * (identity, timestamps, sanitization, group admission, media gating, F.3
 * notices) live in core.
 *
 * AS id: matrix-china-dingtalk | ghost namespace: @dt_* (core PLATFORM_PREFIX
 * "dt", see ghostLocalpart) | port: 127.0.0.1:9003.
 */
export const ADAPTER = {
  platform: "dingtalk",
  asId: "matrix-china-dingtalk",
  ghostNamespace: "@dt_",
  port: 9003,
} as const;

// Config + credentials.
export * from "./config.js";
// Wire types.
export * from "./types.js";
// Redacting logger.
export * from "./logger.js";
// HTTP helpers (injectable fetch + timeouts).
export * from "./http.js";
// OAuth token manager.
export * from "./token.js";
// Inbound normalization (pure) + media descriptors.
export * from "./inbound.js";
export * from "./inbound-media.js";
// Outbound transport: send, media, AI-card, chunker, orchestration.
export * from "./send.js";
export * from "./media.js";
export * from "./card.js";
export * from "./outbound.js";
// Live transport + inbound download + the RemoteAdapter.
export * from "./transport.js";
export * from "./inbound-download.js";
export * from "./adapter.js";
