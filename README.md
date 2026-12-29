# matrix-china-im

WeChat / WeCom / DingTalk <-> [Matrix](https://matrix.org) (Synapse) **portal-room bridges**.
A polyglot (**Rust + TypeScript**) monorepo producing **three Matrix Application Services**
that mirror IM conversations bidirectionally into Synapse rooms.

> **Design authority:** [`docs/DESIGN.md`](docs/DESIGN.md) - the system design spec
> (architecture, adapter sourcing, Matrix core, deployment, DSH-Movie integration,
> licensing, milestones, verification).

## Bridges

| Bridge | Language | Package / crate | AS id | Ghost namespace | Port | Maturity |
|---|---|---|---|---|---|---|
| DingTalk | TypeScript | `@matrix-china-im/dingtalk` | `matrix-china-dingtalk` | `@dingtalk_*` | `127.0.0.1:9003` | **Production-ready** |
| WeCom | TypeScript | `@matrix-china-im/wecom` | `matrix-china-wecom` | `@wecom_*` | `127.0.0.1:9002` | **Production-ready** |
| personal WeChat | Rust | `matrix-china-wechat` | `matrix-china-wechat` | `@wechat_*` | `127.0.0.1:9001` | **Experimental** |

## Supported vs Experimental

- **Supported (production-ready):** **DingTalk** and **WeCom** - both use **official** APIs
  (DingTalk Stream mode; WeCom WS). On by default.
- **Experimental:** **personal WeChat** - uses an **unofficial** protocol that may violate
  Tencent's ToS and can get an account **banned**. Gated behind `allow_personal_wechat`
  (**off by default**), lab/test only, dedicated disposable accounts. It is **never**
  production-ready in v1 regardless of test results. See [`SECURITY.md`](SECURITY.md).

## Non-goals (v1)

- No **multi-account** personal-WeChat in a single process (1 process = 1 account).
- No **multi-host** deployment (bridge != Synapse host); v1 is single-host over loopback.
- No **per-conversation flag override** (flags are bridge-instance-global).
- No **MXC/media retention** management (delegated to the homeserver).
- No **ghost GC** (ghosts are persistent, mautrix-style).
- No **fuzz/chaos** testing (deferred hardening track).
- **No migration** from any prior OpenClaw IM deployment - this is **greenfield / fresh-start only**.

Details + rationale: [`docs/DESIGN.md`](docs/DESIGN.md) (Part A + Part N).

## How this differs from mautrix-* bridges

- **Polyglot:** the WeChat bridge is **Rust** (links the MIT `agent-wechat` crates via
  `matrix-sdk-appservice`); WeCom + DingTalk are **TypeScript** (vendored MIT
  `openclaw-china` transports via `matrix-appservice-bridge`). Two core implementations.
- **Chinese-IM-specific:** built for WeChat / WeCom / DingTalk semantics (mention-only
  group gating, cards, media quirks, quote/reply mapping).
- **Parity by spec, not by shared library:** the two cores are kept behaviourally
  consistent by the normative **AMSS** (`docs/adapter-message-semantics.md`) and shared
  **golden conformance fixtures** asserted by BOTH `vitest` and `cargo test`.

## Repository layout

```
packages/core        @matrix-china-im/core      shared TS Matrix core
packages/wecom       @matrix-china-im/wecom     WeCom adapter (TS)
packages/dingtalk    @matrix-china-im/dingtalk  DingTalk adapter (TS)
crates/wechat-bridge matrix-china-wechat        WeChat bridge (Rust)
vendor/              MIT-derived openclaw-china transport (provenance: vendor/UPSTREAM.md)
deploy/              systemd units, env templates, scripts, docker-compose, synapse snippet
docs/                DESIGN.md (frozen spec) + AMSS, contract, ops, pins, extending, smoke
```

## Getting started (M0 skeleton - implementation lands M1+)

Prereqs: Node >= 20 + pnpm >= 9, Rust stable, **FFmpeg** (both TS and Rust test jobs).

```bash
pnpm install --frozen-lockfile      # TS workspace
cargo fetch --locked                # Rust workspace
./deploy/scripts/check-deps.sh      # verify ffmpeg
```

Per-bridge install/quickstart (registration generation, `homeserver.yaml` wiring,
systemd/docker, first-run login) is documented under [`docs/`](docs/) - completed at M8.1.

## Development & verification

See [`CONTRIBUTING.md`](CONTRIBUTING.md). Conformance fixtures are asserted by both
language test runners against AMSS rule IDs.

## License & attribution

**MIT** - see [`LICENSE`](LICENSE) and [`THIRD_PARTY_NOTICES.txt`](THIRD_PARTY_NOTICES.txt).

> This project is **not affiliated with** Tencent, WeChat, WeCom, DingTalk, or the
> Matrix.org Foundation.
