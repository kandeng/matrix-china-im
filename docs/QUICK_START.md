# Quick start

A fast orientation to **matrix-china-im** — three Matrix appservice bridges that
mirror WeChat (Rust `:9001`), WeCom (TS `:9002`), and DingTalk (TS `:9003`)
conversations into Synapse portal rooms.

> **Full step-by-step install** (prerequisites/toolchains, PostgreSQL, optional
> Caddy, Synapse, Element Web, the bridges, a consolidated systemd lifecycle +
> journal-log section, and per-component uninstall) lives in
> [`INSTALLATION.md`](INSTALLATION.md). **Day-2 operations** (secrets, safe stop,
> backup/restore/upgrade, metrics, log rotation) are in
> [`deployment-ops.md`](deployment-ops.md). **Design rationale** is in
> [`DESIGN.md`](DESIGN.md).

---

## The short path

Follow [`INSTALLATION.md`](INSTALLATION.md); in order:

1. **Prerequisites** — base packages, FFmpeg, Node ≥ 20 + pnpm ≥ 9, Rust —
   [§1](INSTALLATION.md#1-prerequisites).
2. **PostgreSQL** — Synapse's production database — [§2](INSTALLATION.md#2-postgresql).
3. **Caddy** (optional) — TLS / public domain / Element Web over HTTPS / federation;
   **not** needed for a loopback lab and never needed by the bridges —
   [§3](INSTALLATION.md#3-caddy-optional).
4. **Synapse** — the homeserver — [§4](INSTALLATION.md#4-synapse).
5. **Element Web** — the browser client you use to chat and manage the control room —
   [§5](INSTALLATION.md#5-element-web).
6. **matrix-china-im bridges** — build → configure → register → wire → deploy as
   systemd → verify — [§6](INSTALLATION.md#6-matrix-china-im-bridges).
7. **Service lifecycle and logs** — start/stop/restart/status + journal for every
   service, in one place — [§7](INSTALLATION.md#7-service-lifecycle-and-logs).

Prereqs in one line: Ubuntu 22.04, Node ≥ 20 + pnpm ≥ 9, Rust stable, **FFmpeg**,
a reachable Synapse (loopback default `http://127.0.0.1:8008`).

```bash
./deploy/scripts/check-deps.sh      # verify ffmpeg/ffprobe
```

## What happens at runtime

*(A dedicated `USAGE.md` will follow; this is the quick picture.)*

- An inbound IM conversation is mirrored into a Matrix **portal room**; remote
  participants appear as **ghosts** (`@wecom_*`, `@dingtalk_*`, `@wechat_*`);
  Matrix replies are relayed back to the IM platform.
- **Health:** `curl -s http://127.0.0.1:9002/health` (and `:9001`/`:9003`) — `200`
  ok / `503` degraded|stalled.
- **Metrics:** `curl -s http://127.0.0.1:9002/metrics` (Prometheus text, loopback only).
- **First-run login:** WeCom/DingTalk use their official APIs (credentials in the
  env file). Personal WeChat is a **QR login** and is gated — see
  [Security](#security) below.
- **Control room:** operator `!`-commands (`!status`, `!list-portals`,
  `!retry-failed`, `!<platform> login`, `!help`) work **only** in the rooms listed
  in `CONTROL_ROOM_IDS` and **only** for allowlisted admins (`CONTROL_ROOM_ADMINS`)
  at power level >= `CONTROL_ROOM_MIN_PL_WRITE`.
- **Live smoke checklists** (operator manual phase): [`smoke/`](smoke/).

## Development & contribution

Building, testing, and the contribution conventions live in
[`CONTRIBUTING.md`](CONTRIBUTING.md). Release history is in
[`CHANGELOG.md`](CHANGELOG.md).

---

## Security

### Reporting a vulnerability
Please report security vulnerabilities **privately** — do NOT open a public issue.
Use GitHub's private vulnerability reporting (if enabled) or the maintainer's
contact. We will acknowledge within 5 business days and coordinate disclosure.

### Never paste secrets
When reporting issues or asking for help, **never** paste:
- `as_token` / `hs_token` or your `registration.yaml`
- any `*.env` contents, access tokens, or WeChat credentials / QR codes

Redact them first. The bridges log with token/secret redaction
([`DESIGN.md`](DESIGN.md) I.3).

### Supported versions
See the release/versioning policy in [`DESIGN.md`](DESIGN.md) K.1. Only the latest
released version of each bridge receives security fixes.

### personal-WeChat — ToS / ban risk
The personal-WeChat bridge uses an **unofficial** protocol. Running it may violate
Tencent's Terms of Service and can result in **account suspension or ban**. It is
**experimental** and gated behind `allow_personal_wechat` / `ALLOW_PERSONAL_WECHAT`
(**off by default**). Use only in lab/test environments with **dedicated disposable
accounts**, never a primary account, and never treat it as production-ready
([`DESIGN.md`](DESIGN.md) Part N; opt-in procedure in
[`deployment-ops.md`](deployment-ops.md#personal-wechat-opt-in-experimental)).
