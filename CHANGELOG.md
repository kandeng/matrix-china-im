# Changelog

All notable changes to this project are documented here.
Format: Keep a Changelog. Versioning: SemVer (see docs/DESIGN.md K.1).

## [Unreleased]
### Added
- M5 Appservice wiring x3 against local Synapse (DESIGN.md Part L). Registers all three
  appservices (WeChat=Rust :9001, WeCom=TS :9002, DingTalk=TS :9003) against a real
  Synapse and proves the full acceptance set: transactions arrive + `txnId` dedup,
  inbound portal creation (exact E.2 settings) + ghost provisioning + media upload
  (MXC -> `m.image`), outbound filter + loop/echo guard + MXC download, and
  retries/backoff/circuit-breaker. Live smoke vs the production Synapse at
  `127.0.0.1:8008`: **64 passed / 0 failed / 0 skipped**; teardown restores
  `homeserver.yaml` byte-for-byte (reversible). Default CI stays offline + deterministic
  (the live smoke is a separate local harness per DESIGN.md M.4).
  - Batch A: Rust `LiveMatrixClient` (`crates/wechat-bridge/src/matrix/live_client.rs`)
    over the **adopted** `matrix-sdk` `=0.21.0` behind the existing `MatrixClient` port.
    matrix-sdk supplies the homeserver URL + a shared `reqwest` 0.13 handle
    (`http_client().raw()`); AS writes are raw CS-API calls with
    `Authorization: Bearer <as_token>` + the `?user_id=<ghost>` impersonation override
    (`matrix-sdk-appservice` remains UNPUBLISHED). Offline unit tests drive a local
    `axum` stub homeserver (no Synapse, no network egress).
  - Batch B: TS core live matrix seam (`packages/core/src/matrix/`) - the
    `MatrixClient` port + `AppserviceMatrixClient` (bot-sdk), the transaction receiver
    (`AppserviceRunner`/`processTransaction`: `hs_token` verify, `txnId` dedup, outbound
    filter + loop guard), the inbound `pipeline.ts` (`MatrixToRemoteHandler` +
    `createAdapterSender`), the `runtime.ts` composition, and the outbound
    retry/backoff/circuit-breaker facade (`OutboundDispatcher`) on the FIFO outbox.
  - Batch C: WeCom + DingTalk Matrix boots (`packages/{wecom,dingtalk}/src/main.ts` +
    `bin`), wiring inbound -> core pipeline -> Matrix emit and Matrix -> outbound filter
    -> `RemoteAdapter` send, with offline fake transports for the harness.
  - Batch D: shared local-Synapse harness (`deploy/harness/`: `m5-setup.sh`,
    `m5-smoke.sh`, `m5-teardown.sh`, `smoke.ts`, `cleanup.ts`, `lib/`) + the LIVE smoke
    run against the production Synapse (secrets gitignored).

### Fixed
- Appservice `hs_token` auth (Rust `receiver.rs` + TS `appservice.ts`): Synapse 1.157+
  presents the token via the `Authorization: Bearer` header (MSC2684), not the legacy
  `?access_token=` query param. Both receivers now accept EITHER source; a query-only
  read 403'd every real push and head-of-line-blocked the AS transaction queue.
- Outbound media integrity (TS `pipeline.ts`): the outbox `JSON.stringify`/`JSON.parse`
  round-trip corrupted binary `media[].data` (Uint8Array/Buffer -> object with no
  `byteLength`), so adapter media uploads silently dropped. A base64 `OutboundWire`
  codec now preserves bytes end-to-end (encode at enqueue, decode at the adapter
  sender); the pipeline test asserts byte-for-byte media integrity across the round-trip.
- `live.ts` auto-joins the ghost before send (matrix-appservice-bridge `Intent` parity).
- M4 WeChat bridge (Rust, `crates/wechat-bridge`) - a native Rust projection of the
  shared AMSS core asserting the SAME golden conformance fixtures as the TypeScript
  core (DESIGN.md M.1, acceptance #9). Personal WeChat is PERMANENTLY EXPERIMENTAL
  (unofficial protocol, ToS/ban risk): gated behind `allow_personal_wechat` (off),
  no live-WeChat testing.
  - Batch A: Rust `core` parity (ids/sanitize/timestamps/prefix/relates/media/group
    admission/registration/health/control-room/provisioning) + cross-language
    conformance fixtures (`tests/conformance.rs`).
  - Batch B: Rust `persist` (Part H) - SQLite mapping store, two-layer dedup +
    `txnId` LRU, FIFO outbox with backoff/circuit-breaker, replay-safe custody
    journal (0600/fsync/atomic-rename); parity tests (`tests/persist.rs`).
  - Batch C: Matrix layer (Part E) - hand-rolled axum appservice receiver
    (`PUT /_matrix/app/v1/transactions/{txnId}`, E.1 fallback since
    `matrix-sdk-appservice` is UNPUBLISHED), injectable `MatrixClient` port +
    offline fake, MXC/ffmpeg media helpers.
  - Batch D: WeChat backend seam (D.2.1/D.3.1) - `WechatBackend` port trait +
    synthetic `FakeWechatBackend` (since `wechat-hub` is UNPUBLISHED), inbound
    normalization, 15-minute catch-up window, ephemeral QR-login PNG lifecycle,
    bounded identity-gated media-cache janitor.
  - Batch E: assembled inbound adapter (`adapter/pipeline.rs`: dedup -> policy ->
    group admission -> media/F.3 notices -> portal+ghost -> emit -> event-mapping),
    bridge-local DM/group allow-list policy, fail-closed config (`EX_CONFIG`=78),
    and the `main.rs` boot harness (`--generate-registration`, `/health`, AS-receiver
    serve with graceful shutdown); outbound stays disabled while the gate is off.
- M3 WeCom bridge (TypeScript, `packages/wecom`): WS + webhook transports, inbound
  normalization/media decrypt, outbound proactive send + native media + streaming
  reply-context, `RemoteAdapter` + verifier.
- M2 DingTalk bridge (TypeScript, `packages/dingtalk`): pure inbound normalization +
  media descriptors, outbound send/media/AI-card + markdown chunker, live stream
  transport + inbound download, `RemoteAdapter` + verifier.
- M0 repository skeleton: pnpm workspace (packages/core, packages/wecom,
  packages/dingtalk), cargo workspace (crates/wechat-bridge), deploy/, docs/,
  vendor/, .github/, LICENSE (MIT), THIRD_PARTY_NOTICES.txt.
- docs/DESIGN.md: the system design spec.

## [0.0.0] - not yet released
