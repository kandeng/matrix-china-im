# agent-wechat crate pins & upgrade procedure

> **Status: M4 in progress (Batches A + B landed).** Two of the design's crate premises
> were found **broken** during M4 version resolution, forcing the design-sanctioned
> fallbacks (DESIGN.md E.1 and D.3.1). Personal WeChat has **no official API**; it
> stays **permanently EXPERIMENTAL**, gated behind `allow_personal_wechat` (off),
> with **no live-WeChat testing**.

## M4.0 crate-availability findings (last verified 2026-08-09)
- **`matrix-sdk-appservice` is UNPUBLISHED.** crates.io has only `0.0.1-reserved`
  (a name-squat placeholder: "SOON: Appservice SDK based on the matrix-sdk").
  -> **Fallback (E.1):** hand-rolled `axum` `PUT /_matrix/app/v1/transactions/{txnId}`
  (verify `hs_token`, dedup `txnId`, deserialize `ruma` events, dispatch) +
  `matrix-sdk` clients for ghost provisioning / send / media. Lands at Batch C.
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
### Resolved & in use (Batch A core parity + Batch B persistence)
| Crate | Version | Role | Notes |
|---|---|---|---|
| `serde` | `1` (derive) | typed contracts / fixture (de)serialization | workspace dep |
| `serde_json` | `1` | conformance loader + custody journal + outbox payloads | runtime dep (Batch B) |
| `unicode-normalization` | `0.1` (resolves `0.1.26`) | NFKC for AMSS SANITIZE-3 | matches TS `String.normalize("NFKC")` |
| `rusqlite` | `0.44` (bundled, resolves `0.44.0`) | durable SQLite mapping/dedup/outbox store (Part H) | `bundled` = no system `libsqlite3`; mirrors better-sqlite3 prebuilds |
| `sha2` | `0.10` (resolves `0.10.9`) | DEDUP-4 `sha256(scope+peer+logical)` send idempotency key | byte-parity with TS `node:crypto` |
| `thiserror` | `2` (resolves `2.0.27`) | typed `StoreError` | |
| `tempfile` | `3` (resolves `3.27.0`) | hermetic temp dirs for store/journal parity tests | dev-dependency |

### Staged for later M4 batches (to be pinned EXACT `=semver` when adopted)
| Crate | Version (crates.io today) | Batch | Role |
|---|---|---|---|
| `matrix-sdk` | `0.21.0` | C | Matrix client-server (ghosts/send/media) |
| `axum` | `0.8.9` | C | AS transaction receiver (E.1 fallback) |
| `ruma` | `0.18.0` | C | event/txn (de)serialization |
| `tokio` / `anyhow` / `tracing` | `1` / `1` / `0.1` | C-E | async runtime, error context, logging |
| `wechat-protocol`/`-media`/`-platform`/`-profile`/`-calls` | `4.18.0` | D (optional) | real-backend seam only if the daemon path is exercised |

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
