/**
 * @matrix-china-im/core - shared TypeScript Matrix core (M1, in progress).
 *
 * Implements the AMSS (docs/adapter-message-semantics.md) semantics layer that is
 * asserted cross-language by the golden conformance fixtures. The appservice-facing
 * layers (portal/ghost provisioning, mapping store, FIFO outbox, media/MXC, control
 * room, /health, --generate-registration) land in the following M1 batches.
 */
export * from "./types.js";
export * from "./sanitize.js";
export * from "./timestamps.js";
export * from "./ids.js";
export * from "./group-admission.js";

export const CORE_PACKAGE = "@matrix-china-im/core";
export const AMSS_VERSION = "1.0.0";
