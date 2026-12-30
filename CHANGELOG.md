# Changelog

All notable changes to this project are documented here.
Format: Keep a Changelog. Versioning: SemVer (see docs/DESIGN.md K.1).

## [Unreleased]
### Added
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
