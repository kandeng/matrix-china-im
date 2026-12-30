/**
 * The live Matrix appservice seam (DESIGN.md E.1 / G.2, M5).
 *
 * - `client.js`: the {@link MatrixClient} port + the live {@link AppserviceMatrixClient}
 *   (over `matrix-appservice-bridge` intents) + the offline {@link FakeMatrixClient}.
 * - `appservice.js`: the transaction receiver — wire types, the pure
 *   {@link processTransaction} pipeline (hs_token verify, txnId dedup, G.2 filter +
 *   echo guard, dispatch), the {@link TxnDeduper} LRU, and the {@link AppserviceRunner}
 *   `node:http` server.
 * - `outbound.js`: the retry/backoff/circuit-breaker facade wiring the send path
 *   onto the FIFO {@link Outbox}.
 *
 * These modules depend on `matrix-appservice-bridge` only *structurally*, so
 * importing them never loads the CJS bridge — the offline core suite stays hermetic.
 */
export * from "./client.js";
export * from "./appservice.js";
export * from "./outbound.js";
