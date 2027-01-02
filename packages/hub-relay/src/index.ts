/**
 * @matrix-china-im/hub-relay — Cross-Platform Hub Relay (design02).
 *
 * A standalone, single-instance Matrix **Client-Server** bot that merges the three
 * per-platform portal rooms (WeChat / WeCom / DingTalk) into one shared "hub" room
 * and routes hub replies back to the originating portal.
 *
 * STATUS (design02 Part Z): **experimental**. This package is the M0 scaffold plus
 * the spike-independent skeleton (config + validation, durable state, `/sync`
 * client with bounded initial sync, text-only inbound normalization, strict
 * reply-to routing, sender allow-list, ordered correlation ladder, pid-lock,
 * health, metrics, offline tests). The **hub→portal send path (M2) is GATED** on
 * the Part P spike and is disabled by default (`outbound_enabled=false`).
 *
 * It is deliberately NOT an application service: the bridges receive events only
 * via AS transaction push against exclusive namespaces, so a second AS could never
 * see portal events (design02 Part B). The relay is therefore a CS bot with a
 * net-new `/sync` loop.
 */

// Identity + domain types.
export * from "./types.js";
// Redacting logger.
export * from "./logger.js";
// Config loader + strict-MVP validation.
export * from "./config.js";
// Durable state (design02 Part I): contract + memory + SQLite impls.
export * from "./store/relay-store.js";
export * from "./store/memory-store.js";
export * from "./store/sqlite-store.js";
// Pure pipeline: text-only inbound normalization, strict reply-to routing +
// allow-list, and the ordered echo-correlation ladder.
export * from "./normalize.js";
export * from "./routing.js";
export * from "./correlation.js";
// Runtime: CS client port + HTTP impl, the /sync loop, the orchestrator, /health.
export * from "./matrix-client.js";
export * from "./sync.js";
export * from "./relay.js";
export * from "./health.js";
