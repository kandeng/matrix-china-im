/**
 * @matrix-china-im/core - shared TypeScript Matrix core (M1, in progress).
 *
 * Implements the AMSS (docs/adapter-message-semantics.md) semantics layer, the
 * stateful core (mapping store contract + offline reference impl, two-layer dedup,
 * FIFO outbox, m.relates_to, pacing, sender-prefix), and the media/MXC helpers.
 * The SQLite-backed store and the appservice layer (portal/ghost provisioning,
 * control room, /health, --generate-registration) land in the following M1 batches.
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

export const CORE_PACKAGE = "@matrix-china-im/core";
export const AMSS_VERSION = "1.0.0";
