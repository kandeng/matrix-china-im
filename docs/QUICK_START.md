# Quick start

Get the three bridges (WeChat = Rust `:9001`, WeCom = TS `:9002`, DingTalk = TS
`:9003`) built, configured, and running against a local Synapse. For the full
operator runbook (systemd, secrets, backup/restore, metrics, Synapse wiring) see
[`deployment-ops.md`](deployment-ops.md); for the design rationale see
[`DESIGN.md`](DESIGN.md).

---

## 1. Prerequisites

- **Node.js >= 20** and **pnpm >= 9** (`corepack enable`).
- **Rust stable** toolchain (rustup) + `cargo`.
- **FFmpeg** — required by BOTH the TS and Rust media-transcode paths (and a hard
  dependency for WeChat SILK voice notes). On Ubuntu: `sudo apt-get install -y ffmpeg`.
- A reachable **Synapse** homeserver (single-host loopback default: `http://127.0.0.1:8008`).

Verify FFmpeg:

```bash
./deploy/scripts/check-deps.sh
```

## 2. Install & build

```bash
pnpm install --frozen-lockfile      # TS workspace (core, wecom, dingtalk)
cargo fetch --locked                # Rust workspace (wechat-bridge)

pnpm -r build                       # emits packages/*/dist/main.js
cargo build --release -p matrix-china-wechat   # emits the Rust binary
```

## 3. Configure

Each bridge reads its own **`0600`** env file (never one shared `.env`). Copy the
templates and fill in your secrets:

```bash
cd deploy/env
for b in wechat wecom dingtalk; do cp "$b.env.example" "$b.env"; chmod 0600 "$b.env"; done
chmod 0700 deploy/env
```

Set at minimum: `DOMAIN` (your Synapse `server_name`), the platform credentials
(`WECOM_*` / `DINGTALK_*`), and reconcile `AS_TOKEN`/`HS_TOKEN` with the
registrations you generate next.

## 4. Generate registrations & wire Synapse

```bash
# WeChat (Rust) — writes the file at the given path
crates/wechat-bridge/target/release/matrix-china-wechat \
  --generate-registration deploy/synapse/registration-wechat.yaml
# WeCom / DingTalk (TS) — print YAML, redirect to the 0600 path
node packages/wecom/dist/main.js    --generate-registration > deploy/synapse/registration-wecom.yaml
node packages/dingtalk/dist/main.js --generate-registration > deploy/synapse/registration-dingtalk.yaml
chmod 0600 deploy/synapse/registration-*.yaml
```

Copy each registration's `as_token`/`hs_token` into the matching
`deploy/env/<bridge>.env`, point Synapse at all three files
(`app_service_config_files:` in `homeserver.yaml`), then restart Synapse. Full
instructions + the namespace table: [`deployment-ops.md`](deployment-ops.md#synapse-homeserveryaml-wiring-part-e).

## 5. Run

**systemd (the supported path).** Install the user units, enable linger, start:

```bash
mkdir -p ~/.config/systemd/user
cp deploy/systemd/*.service deploy/systemd/im-bridges.target ~/.config/systemd/user/
systemctl --user daemon-reload
loginctl enable-linger "$USER"          # survive SSH disconnect + start at boot
systemctl --user start im-bridges.target   # or a single unit, e.g. wecom-bridge.service
```

**Foreground (quick check).**

```bash
node packages/wecom/dist/main.js serve --registration deploy/synapse/registration-wecom.yaml
crates/wechat-bridge/target/release/matrix-china-wechat    # reads WECHAT_* env
```

**Stop safely.** `systemctl --user stop` is a no-op for hand-started processes —
use the identity-gated sweeper:

```bash
deploy/scripts/stop.sh --dry-run    # preview
deploy/scripts/stop.sh              # PID-file identity stop, then port-sweep fallback
```

## 6. Verify & use

- **Health:** `curl -s http://127.0.0.1:9002/health` (and `:9001`/`:9003`) — `200`
  ok / `503` degraded|stalled.
- **Metrics:** `curl -s http://127.0.0.1:9002/metrics` (Prometheus text, loopback only).
- **What happens at runtime:** an inbound IM conversation is mirrored into a Matrix
  **portal room**; remote participants appear as **ghosts** (`@wecom_*`,
  `@dingtalk_*`, `@wechat_*`); Matrix replies are relayed back to the IM platform.
- **First-run login:** WeCom/DingTalk use their official APIs (credentials in the
  env file). Personal WeChat is a **QR login** and is gated — see
  [Security](#security) below.
- **Control room:** operator `!`-commands (`!status`, `!list-portals`,
  `!retry-failed`, `!<platform> login`, `!help`) work **only** in the rooms listed
  in `CONTROL_ROOM_IDS` and **only** for allowlisted admins (`CONTROL_ROOM_ADMINS`)
  at power level >= `CONTROL_ROOM_MIN_PL_WRITE`.
- **Live smoke checklists** (operator manual phase): [`smoke/`](smoke/).

## 7. Development & contribution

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
