# agent-wechat crate pins & upgrade procedure

> **Status: M4 in progress (Batches A + B + C landed).** Two of the design's crate premises
> were found **broken** during M4 version resolution, forcing the design-sanctioned
> fallbacks (DESIGN.md E.1 and D.3.1). Personal WeChat has **no official API**; it
> stays **permanently EXPERIMENTAL**, gated behind `allow_personal_wechat` (off),
> with **no live-WeChat testing**.

## M4.0 crate-availability findings (last verified 2026-08-09)
- **`matrix-sdk-appservice` is UNPUBLISHED.** crates.io has only `0.0.1-reserved`
  (a name-squat placeholder: "SOON: Appservice SDK based on the matrix-sdk").
  -> **Fallback (E.1):** hand-rolled `axum` `PUT /_matrix/app/v1/transactions/{txnId}`
  (verify `hs_token`, dedup `txnId`, deserialize the events, dispatch) landed at
  Batch C in `crates/wechat-bridge/src/matrix/receiver.rs`. Event (de)serialization
  uses **hand-rolled minimal `serde` structs** (`matrix/events.rs`) rather than
  `ruma` — the transaction surface needs only `type`/`room_id`/`sender`/`event_id`/
  `content`/`state_key`, so `ruma` was **not adopted** (keeps the dep tree light).
  The `matrix-sdk` clients for ghost provisioning / send / media are **deferred to
  Batch E** behind the injectable `MatrixClient` port (`matrix/client.rs`), which an
  offline `FakeMatrixClient` satisfies for the hermetic suite.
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
  to a separately-run `wx serve` for real-world use. Lands at Batch D.

## Pins
### Resolved & in use (Batch A core parity + Batch B persistence + Batch C matrix layer)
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
| `tokio` | `1` (rt-multi-thread, macros, process) | async runtime + ffmpeg `tokio::process::Command` (I.4) | |
| `async-trait` | `0.1` (resolves `0.1.95`) | dyn-erase the `MatrixClient` port | native async-fn-in-trait is not dyn-compatible |
| `tempfile` | `3` (resolves `3.27.0`) | hermetic temp dirs for store/journal parity tests | dev-dependency |
| `tower` | `0.5` (util, resolves `0.5.3`) | `ServiceExt::oneshot` in-process axum router test | dev-dependency |

### Staged for later M4 batches (to be pinned EXACT `=semver` when adopted)
| Crate | Version (crates.io today) | Batch | Role |
|---|---|---|---|
| `matrix-sdk` | `0.21.0` | E | real `MatrixClient` impl (ghosts/send/media) behind the Batch-C port |
| `anyhow` / `tracing` | `1` / `0.1` | E | error context + structured logging in the boot/adapter |
| `wechat-protocol`/`-media`/`-platform`/`-profile`/`-calls` | `4.18.0` | D (optional) | real-backend seam only if the daemon path is exercised |

> **Not adopted:** `ruma` — the E.1 receiver hand-rolls minimal `serde` event types
> (`matrix/events.rs`); `matrix-sdk-appservice` — UNPUBLISHED (see findings above).

## Upgrade procedure
1. Bump the exact pin in `crates/wechat-bridge/Cargo.toml`.
2. `cargo update -p <crate> --precise <new>`; refresh `Cargo.lock`.
3. Run the **regression checklist** below; all AMSS fixtures must stay green.
4. Record the bump in `CHANGELOG.md` (semver per DESIGN.md K.1).

## Regression checklist
- [ ] `cargo test --locked` green (incl. AMSS conformance fixtures).
- [ ] `cargo clippy -- -D warnings` clean.
- [ ] `cargo-audit` / `cargo-deny` no high/critical advisories.
- [ ] Login/QR, inbound+outbound text, media, quote/reply, group mention-gating.
- [ ] Fail-closed behaviour on bad config (EX_CONFIG=78).
