/**
 * @matrix-china-im/core - shared TypeScript Matrix core (M1).
 *
 * Implements the AMSS (docs/specs/adapter-message-semantics.md) semantics layer, the
 * stateful core (mapping store contract + offline reference impl, two-layer dedup,
 * FIFO outbox, m.relates_to, pacing, sender-prefix), the media/MXC helpers, the
 * SQLite-backed store, and the appservice layer (portal/ghost provisioning,
 * control room, /health, --generate-registration). The appservice modules are
 * pure, framework-agnostic logic; the live matrix-appservice-bridge wiring that
 * executes these payloads against Synapse lives in `./matrix` (M5): the
 * {@link MatrixClient} port + {@link AppserviceMatrixClient}, the transaction
 * receiver ({@link processTransaction}/{@link AppserviceRunner}), and the outbound
 * retry/backoff/circuit-breaker facade ({@link OutboundDispatcher}).
 */
export * from "./types.js";
export * from "./sanitize.js";
export * from "./timestamps.js";
export * from "./ids.js";
export * from "./group-admission.js";
export * from "./store.js";
export * from "./memory-store.js";
export * from "./dedup.js";
export * from "./outbox.js";
export * from "./relates.js";
export * from "./pacing.js";
export * from "./sender-prefix.js";
export * from "./media.js";
export * from "./sqlite-store.js";
export * from "./registration.js";
export * from "./health.js";
export * from "./metrics.js";
export * from "./operator-config.js";
export * from "./membership.js";
export * from "./provisioning.js";
export * from "./consumer-semantics.js";
export * from "./control-room.js";
export * from "./card.js";
export * from "./media-failure.js";
export * from "./pid-file.js";
export * from "./matrix/index.js";

export const CORE_PACKAGE = "@matrix-china-im/core";
export const AMSS_VERSION = "1.0.0";
