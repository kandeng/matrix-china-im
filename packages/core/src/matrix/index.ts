/**
 * The live Matrix appservice seam (design.md E.1 / G.2, M5).
 *
 * - `client.js`: the {@link MatrixClient} port + the live {@link AppserviceMatrixClient}
 *   (over `matrix-appservice-bridge` intents) + the offline {@link FakeMatrixClient}.
 * - `appservice.js`: the transaction receiver — wire types, the pure
 *   {@link processTransaction} pipeline (hs_token verify, txnId dedup, G.2 filter +
 *   echo guard, dispatch), the {@link TxnDeduper} LRU, and the {@link AppserviceRunner}
 *   `node:http` server.
 * - `outbound.js`: the retry/backoff/circuit-breaker facade wiring the send path
 *   onto the FIFO {@link Outbox}.
 * - `pipeline.js`: the two bridge pipelines — {@link InboundPipeline} (remote ->
 *   Matrix: portal/ghost provisioning + MEDIA-* gated emit) and
 *   {@link MatrixToRemoteHandler} (Matrix -> remote: display-name resolution, MXC
 *   download, QUOTE-3 reverse-map -> FIFO dispatcher), plus {@link createAdapterSender}.
 * - `runtime.js`: {@link BridgeRuntime} composing adapter + client + store +
 *   receiver + pipelines into one start/tick/stop lifecycle.
 * - `control-room-runtime.js`: {@link ControlRoomDispatcher} — the G.3/I.11
 *   control-room sink wiring the pure command surface to a live client (M6).
 * - `live.js`: the LIVE {@link IntentFactory} over `@vector-im/matrix-bot-sdk`
 *   (imported *dynamically*, so the offline barrel never loads the CJS SDK).
 *
 * These modules depend on `matrix-appservice-bridge` / `matrix-bot-sdk` only
 * *structurally* (or via dynamic import), so importing them never loads the CJS
 * bridge — the offline core suite stays hermetic.
 */
export * from "./client.js";
export * from "./appservice.js";
export * from "./outbound.js";
export * from "./pipeline.js";
export * from "./control-room-runtime.js";
export * from "./runtime.js";
export * from "./live.js";
