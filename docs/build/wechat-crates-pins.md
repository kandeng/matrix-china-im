# agent-wechat crate pins & upgrade procedure

> **Status: M6 COMPLETE (Operator control & observability landed).** M5 landed the
> Appservice wiring x3 against local Synapse; M6 adds `/health` + opt-in `/metrics`,
> the I.11 control-room authz surface, and the store/client power-level extensions -
> with **no new crate dependencies** (see M6.0 below). Two of the
> design's crate premises were found **broken** during M4 version resolution, forcing the
> design-sanctioned fallbacks (design01.md E.1 and D.3.1); M5 then **adopted `matrix-sdk`** as
> the live-client backbone (see M5.0 below), reversing the M4 "not adopted" call now that a
> live Synapse path is required. Personal WeChat has **no official API**; it stays
> **permanently EXPERIMENTAL**, gated behind `allow_personal_wechat` (off), with **no
> live-WeChat testing** (the M5 live smoke uses SYNTHETIC WeChat events + wecom/dingtalk
> offline fake transports).

## M4.0 crate-availability findings (last verified 2026-08-09)
- **`matrix-sdk-appservice` is UNPUBLISHED.** crates.io has only `0.0.1-reserved`
  (a name-squat placeholder: "SOON: Appservice SDK based on the matrix-sdk").
  -> **Fallback (E.1):** hand-rolled `axum` `PUT /_matrix/app/v1/transactions/{txnId}`
  (verify `hs_token`, dedup `txnId`, deserialize the events, dispatch) landed at
  Batch C in `crates/wechat-bridge/src/matrix/receiver.rs`. Event (de)serialization
  uses **hand-rolled minimal `serde` structs** (`matrix/events.rs`) rather than
  `ruma` — the transaction surface needs only `type`/`room_id`/`sender`/`event_id`/
  `content`/`state_key`, so `ruma` was **not adopted** (keeps the dep tree light).
  The `matrix-sdk` clients for ghost provisioning / send / media were **NOT adopted**:
  the bridge stays **offline** behind the injectable `MatrixClient` port
  (`matrix/client.rs`), which the hermetic `FakeMatrixClient` satisfies for the full
  suite. A live Synapse-backed client is **not required** by the M4 Definition of
  Done (personal-WeChat is gated off with no live testing), so the heavy dependency
  and its CI surface were avoided.
- **`wechat-hub` is UNPUBLISHED and its source is NOT in the public repo.**
  `cargo search wechat-hub` returns nothing; `thisnick/agent-wechat`'s
  `packages/rust-crates/` ships only `CHANGELOG.md`/`README.md`/`package.json`, and
  the README lists the five *published* crates (`wechat-platform`, `wechat-media`,
  `wechat-protocol`, `wechat-profile`, `wechat-calls`) - `wechat-hub` is not among
  them. A rev-pinned git dependency is therefore **not viable**, and "embedding" is
  moot (its public API `wechat_hub::start` itself only serves a loopback HTTP API +
  bearer token).
  -> **Fallback (D.3.1):** a `WechatBackend` **port trait** with a **synthetic fake
  backend** driving all offline/conformance/CI tests (hermetic, no network, no live
  WeChat), plus an **optional, feature-gated loopback-HTTP daemon client** that talks
  to a separately-run `wx serve` for real-world use. Landed at Batch D
  (`adapter/backend.rs` + `adapter/fake_backend.rs`).

## M5.0 matrix-sdk adoption (last verified 2026-08-09)
- **`matrix-sdk` `=0.21.0` is now ADOPTED** (M5 Batch A), reversing the M4 deferral:
  design01.md Part L / M5 requires proving transactions arrive + inbound portal/ghost/media +
  outbound filter/loop-guard/MXC-download against a REAL Synapse, so a live homeserver client
  became necessary. It coexists with the existing `axum 0.8` / `tokio 1` / `http 1.x` graph
  (rustls backend via `rustls-aws-lc-rs`, no openssl).
- **AS ghost-send mechanism (M5.0 decision):** `matrix-sdk-appservice` is still UNPUBLISHED,
  and matrix-sdk's typed high-level Room APIs are single-user + sync-dependent — neither fits
  an appservice that acts as MANY namespaced ghosts without a sync loop. So `LiveMatrixClient`
  uses `matrix_sdk::Client` purely as a **backbone** (validated homeserver URL + shared
  connection-pooled `reqwest` via `http_client().raw()`), and issues every E.1-port capability
  as a **raw Client-Server API call** over that shared `reqwest` handle carrying
  `Authorization: Bearer <as_token>` + the `?user_id=<ghost>` impersonation override
  (send/state/profile/media-upload). This is the design01.md E.1 "thin reqwest fallback",
  realised on top of the matrix-sdk HTTP backbone rather than a bare client. Media uses the
  *authenticated* `/_matrix/client/v1/media/*` endpoints a modern Synapse expects from an AS.
  Transient 429/5xx/connect/timeout failures retry with exponential backoff honouring
  `Retry-After`. Offline unit tests assert request-shaping/auth/`user_id`-override/retry/error-
  mapping against a local `axum` stub homeserver (no Synapse, no network egress).
- **M5 live-run findings (Batch D, both fixed):** (1) Synapse 1.157 presents the `hs_token`
  via the `Authorization: Bearer` header (MSC2684), not the legacy `?access_token=` query param
  — both the Rust `receiver.rs` and the TS `appservice.ts` now accept EITHER source (a
  query-only read 403'd every real push and head-of-line-blocked the AS transaction).
  (2) The TS outbox `JSON.stringify`/`JSON.parse` round-trip corrupted binary `media[].data`
  (Uint8Array/Buffer -> object with no `byteLength`, so uploads silently dropped); a base64
  `OutboundWire` codec in `packages/core/src/matrix/pipeline.ts` now preserves bytes
  end-to-end (encode at enqueue, decode at the adapter sender).

## M6.0 metrics-serializer disposition (hand-rolled, zero-dep)
- **The `prometheus` crate was NOT adopted.** design01.md I.6 Tier-2 needs only the
  Prometheus **text exposition format** (`text/plain; version=0.0.4; charset=utf-8`)
  served from `GET /metrics` on the EXISTING loopback axum listener - no new port,
  no registry macros, no histogram/summary machinery. Pulling in `prometheus`
  (~a dozen transitive crates) for a flat counter/gauge catalog was judged
  disproportionate, and - decisively - it would break **TS↔Rust byte-parity**: the
  pure TS core (`packages/core/src/metrics.ts`) is dependency-free and cannot use
  `prom-client`, so the two languages would serialize differently.
  -> **Disposition:** a **hand-rolled, dependency-free** registry + serializer in
  `crates/wechat-bridge/src/core/metrics.rs`, byte-mirroring the TS core and pinned
  by **shared conformance fixtures** (`packages/core/test/fixtures/metrics/*.json`,
  asserted by both `tests/conformance.rs` and the vitest suite). Determinism rules
  both languages honor: metrics in **definition order**; samples sorted by their
  **rendered label string**; label names sorted **alphabetically**; integers without
  a fractional part. M6 added **zero** new crate dependencies (`Cargo.lock` unchanged).
- **Control-room / health / operator-config parity** is likewise hand-rolled in the
  Rust `core` (`control_room.rs`, `health.rs`, `operator_config.rs`, `provisioning.rs`,
  `registration.rs` alias namespace) mirroring the TS core, so the wechat-bridge
  resolves the identical operator posture (`CONTROL_ROOM_*`,
  `METRICS_PROMETHEUS_ENABLED`, `HEALTH_STALL_THRESHOLD_MS`) as wecom/dingtalk.

## Pins
### Resolved & in use (M4 Batches A–E + M5 Batch A: core parity + persistence + matrix layer + backend + adapter/boot + live matrix-sdk client)
| Crate | Version | Role | Notes |
|---|---|---|---|
| `serde` | `1` (derive) | typed contracts / fixture (de)serialization | workspace dep |
| `serde_json` | `1` | conformance loader + custody journal + outbox payloads | runtime dep (Batch B) |
| `unicode-normalization` | `0.1` (resolves `0.1.26`) | NFKC for AMSS SANITIZE-3 | matches TS `String.normalize("NFKC")` |
| `rusqlite` | `0.44` (bundled, resolves `0.44.0`) | durable SQLite mapping/dedup/outbox store (Part H) | `bundled` = no system `libsqlite3`; mirrors better-sqlite3 prebuilds |
| `sha2` | `0.10` (resolves `0.10.9`) | DEDUP-4 `sha256(scope+peer+logical)` send idempotency key | byte-parity with TS `node:crypto` |
| `thiserror` | `2` (resolves `2.0.27`) | typed `StoreError` / `MatrixError` | |
| `getrandom` | `0.4` (resolves `0.4.4`) | `mint_token()` for `--generate-registration` (Part E) | `getrandom::fill(&mut [u8;32])` -> 64-hex |
| `axum` | `0.8` (resolves `0.8.9`) | AS transaction receiver (E.1 fallback) | `PUT /_matrix/app/v1/transactions/{txnId}`; `{param}` path syntax |
| `tokio` | `1` (rt-multi-thread, macros, process, net, signal) | async runtime + ffmpeg `tokio::process::Command` (I.4) + `main.rs` AS-receiver bind/serve (Batch E) | `net` for `TcpListener`/`axum::serve`; `signal` for graceful Ctrl-C shutdown |
| `async-trait` | `0.1` (resolves `0.1.95`) | dyn-erase the `MatrixClient` port | native async-fn-in-trait is not dyn-compatible |
| `tempfile` | `3` (resolves `3.27.0`) | hermetic temp dirs for store/journal parity tests | dev-dependency |
| `tower` | `0.5` (util, resolves `0.5.3`) | `ServiceExt::oneshot` in-process axum router test | dev-dependency |
| `matrix-sdk` | `=0.21.0` (default-features off, `rustls-aws-lc-rs`) | **M5 Batch A**: live-client BACKBONE for `LiveMatrixClient` — validated homeserver URL + shared connection-pooled `reqwest` (`http_client().raw()`); typed single-user/sync APIs NOT used (unsuitable for an appservice acting as many ghosts) | `matrix/live_client.rs`; rustls, no openssl |
| `reqwest` | `0.13` (default-features off, `json`+`query`) | **M5 Batch A**: AS Client-Server API calls over the matrix-sdk shared handle — `Authorization: Bearer <as_token>` + `?user_id=<ghost>` impersonation override; authenticated media `/_matrix/client/v1/media/*`; 429/5xx retry with exponential backoff honouring `Retry-After` | feature-unified to matrix-sdk's reqwest |

### Not adopted (design premises found broken, or unnecessary for the DoD)
| Crate | Version (crates.io today) | Batch | Disposition |
|---|---|---|---|
| ~~`matrix-sdk`~~ | `=0.21.0` | E→**M5 A** | **MOVED to "Resolved & in use"** at M5 Batch A — now the live-client backbone (was deferred at M4 when no live Synapse path was required). See M5.0 above. |
| `matrix-sdk-appservice` | `0.0.1-reserved` | C | **UNPUBLISHED** — axum E.1 hand-rolled receiver instead (`matrix/receiver.rs`). |
| `ruma` | — | C | **NOT adopted** — minimal hand-rolled `serde` event types (`matrix/events.rs`). |
| `anyhow` / `tracing` | `1` / `0.1` | E | **NOT adopted** — `thiserror` typed errors + `eprintln!` boot diagnostics keep the dep tree light. |
| `wechat-hub` | UNPUBLISHED | D | **NOT viable** — source not public; `WechatBackend` port + synthetic `FakeWechatBackend` instead (`adapter/backend.rs`, `adapter/fake_backend.rs`). |
| `wechat-protocol`/`-media`/`-platform`/`-profile`/`-calls` | `4.18.0` | D | **NOT adopted** — only needed if the optional loopback-HTTP daemon path is exercised for real-world use (gated off). |
| `prometheus` | `0.13` | **M6** | **NOT adopted** — hand-rolled zero-dep text serializer (`core/metrics.rs`) byte-mirrors the dep-free TS core + shared conformance fixtures; preserves TS↔Rust parity and adds no transitive crates. See M6.0 above. |

> Batch E assembled the full inbound adapter (`adapter/pipeline.rs`: dedup → policy →
> GA admission → media/F.3 → portal+ghost → emit), the bridge-local policy gate
> (`adapter/policy.rs`), fail-closed config (`config.rs`, `EX_CONFIG`=78), and the
> `main.rs` boot harness (`--generate-registration`, `/health`, AS-receiver serve).

## Upgrade procedure
1. Bump the exact pin in `crates/wechat-bridge/Cargo.toml`.
2. `cargo update -p <crate> --precise <new>`; refresh `Cargo.lock`.
3. Run the **regression checklist** below; all AMSS fixtures must stay green.
4. Record the bump in `CHANGELOG.md` (semver per design01.md K.1).

## Regression checklist
- [ ] `cargo test --locked` green (incl. AMSS conformance fixtures).
- [ ] `cargo clippy -- -D warnings` clean.
- [ ] `cargo-audit` / `cargo-deny` no high/critical advisories.
- [ ] Login/QR, inbound+outbound text, media, quote/reply, group mention-gating.
- [ ] Fail-closed behaviour on bad config (EX_CONFIG=78).
